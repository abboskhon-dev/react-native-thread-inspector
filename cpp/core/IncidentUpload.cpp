#include "IncidentUpload.h"

#include <zlib.h>

#include <algorithm>
#include <array>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <set>

namespace fs = std::filesystem;

namespace rnti {

namespace {

constexpr size_t kBlock = 512;
constexpr char kPrefix[] = "incident-";

class GzipFile {
 public:
  GzipFile(const fs::path &path, uint64_t maxBytes) : out_(path, std::ios::binary | std::ios::trunc), max_(maxBytes) {
    ok_ = static_cast<bool>(out_) && deflateInit2(&z_, 6, Z_DEFLATED, 15 + 16, 8, Z_DEFAULT_STRATEGY) == Z_OK;
    init_ = ok_;
    if (ok_) {
      // Fixed header (mtime 0, OS unknown) so the bytes do not depend on time or host.
      header_.os = 255;
      ok_ = deflateSetHeader(&z_, &header_) == Z_OK;
    }
  }
  ~GzipFile() {
    if (init_) deflateEnd(&z_);
  }

  bool write(const void *data, size_t size) { return pump(data, size, Z_NO_FLUSH); }
  bool finish() { return pump(nullptr, 0, Z_FINISH) && (out_.flush(), static_cast<bool>(out_)); }
  bool tooLarge() const { return tooLarge_; }

 private:
  bool pump(const void *data, size_t size, int flush) {
    if (!ok_) return false;
    z_.next_in = static_cast<Bytef *>(const_cast<void *>(data));
    z_.avail_in = static_cast<uInt>(size);
    std::array<char, 16 * 1024> buf;
    int rc;
    do {
      z_.next_out = reinterpret_cast<Bytef *>(buf.data());
      z_.avail_out = static_cast<uInt>(buf.size());
      rc = deflate(&z_, flush);
      if (rc == Z_STREAM_ERROR) return ok_ = false;
      const size_t produced = buf.size() - z_.avail_out;
      written_ += produced;
      if (written_ > max_) {
        tooLarge_ = true;
        return ok_ = false;
      }
      out_.write(buf.data(), static_cast<std::streamsize>(produced));
      if (!out_) return ok_ = false;
    } while (z_.avail_out == 0 || (flush == Z_FINISH && rc != Z_STREAM_END));
    return true;
  }

  std::ofstream out_;
  z_stream z_{};
  gz_header header_{};
  uint64_t max_;
  uint64_t written_ = 0;
  bool ok_ = false;
  bool init_ = false;
  bool tooLarge_ = false;
};

void octal(char *field, size_t width, uint64_t value) {
  std::snprintf(field, width, "%0*llo", static_cast<int>(width - 1), static_cast<unsigned long long>(value));
}

// ustar splits long paths at a '/' into prefix (155) and name (100).
bool splitName(const std::string &path, char *name, char *prefix) {
  if (path.size() <= 100) {
    std::memcpy(name, path.data(), path.size());
    return true;
  }
  for (size_t cut = path.find('/'); cut != std::string::npos; cut = path.find('/', cut + 1)) {
    if (cut <= 155 && path.size() - cut - 1 <= 100) {
      std::memcpy(prefix, path.data(), cut);
      std::memcpy(name, path.data() + cut + 1, path.size() - cut - 1);
      return true;
    }
  }
  return false;
}

bool writeHeader(GzipFile &gz, const std::string &path, bool dir, uint64_t size) {
  std::array<char, kBlock> h{};
  if (!splitName(path, h.data(), h.data() + 345)) return false;
  octal(h.data() + 100, 8, dir ? 0755 : 0644);
  octal(h.data() + 108, 8, 0);
  octal(h.data() + 116, 8, 0);
  octal(h.data() + 124, 12, size);
  octal(h.data() + 136, 12, 0);
  h[156] = dir ? '5' : '0';
  std::memcpy(h.data() + 257, "ustar", 6);
  std::memcpy(h.data() + 263, "00", 2);
  std::memset(h.data() + 148, ' ', 8);
  unsigned sum = 0;
  for (char c : h) sum += static_cast<unsigned char>(c);
  std::snprintf(h.data() + 148, 7, "%06o", sum);
  return gz.write(h.data(), h.size());
}

bool writeBody(GzipFile &gz, const fs::path &file, uint64_t size) {
  std::ifstream in(file, std::ios::binary);
  std::array<char, 16 * 1024> buf;
  uint64_t left = size;
  while (left > 0) {
    const size_t n = static_cast<size_t>(std::min<uint64_t>(left, buf.size()));
    if (!in.read(buf.data(), static_cast<std::streamsize>(n))) return false;
    if (!gz.write(buf.data(), n)) return false;
    left -= n;
  }
  static const std::array<char, kBlock> zeros{};
  const size_t pad = (kBlock - size % kBlock) % kBlock;
  return gz.write(zeros.data(), pad);
}

bool hidden(const fs::path &p) {
  const std::string n = p.filename().string();
  return !n.empty() && n[0] == '.';
}

fs::path dirPath(const std::string &dir) {
  fs::path p(dir);
  return p.has_filename() ? p : p.parent_path();
}

void setError(std::string *error, const std::string &message) {
  if (error) *error = message;
}

ArchiveResult writeIncidentArchiveImpl(const std::string &incidentDir, const std::string &outPath, uint64_t maxBytes,
                                       std::string *error) {
  const fs::path root = dirPath(incidentDir);
  const std::string top = root.filename().string();
  std::error_code ec;
  if (top.empty() || !fs::is_directory(root, ec)) {
    setError(error, "not an incident directory");
    return ArchiveResult::Failed;
  }

  struct Entry {
    std::string name;
    fs::path path;
    bool dir;
    uint64_t size;
  };
  std::vector<Entry> entries{{top + "/", root, true, 0}};
  fs::recursive_directory_iterator it(root, ec), end;
  for (; !ec && it != end; it.increment(ec)) {
    const fs::directory_entry &e = *it;
    if (hidden(e.path())) {
      if (e.is_directory(ec)) it.disable_recursion_pending();
      continue;
    }
    const std::string rel = top + "/" + fs::relative(e.path(), root, ec).generic_string();
    if (e.is_symlink(ec)) continue;
    if (e.is_directory(ec)) entries.push_back({rel + "/", e.path(), true, 0});
    else if (e.is_regular_file(ec)) entries.push_back({rel, e.path(), false, e.file_size(ec)});
  }
  if (ec) {
    setError(error, "cannot list " + incidentDir + ": " + ec.message());
    return ArchiveResult::Failed;
  }
  std::sort(entries.begin(), entries.end(), [](const Entry &a, const Entry &b) { return a.name < b.name; });

  bool ok;
  bool tooLarge;
  {
    GzipFile gz(outPath, maxBytes);
    ok = true;
    for (const Entry &e : entries) {
      ok = writeHeader(gz, e.name, e.dir, e.size) && (e.dir || writeBody(gz, e.path, e.size));
      if (!ok) break;
    }
    static const std::array<char, 2 * kBlock> trailer{};
    ok = ok && gz.write(trailer.data(), trailer.size()) && gz.finish();
    tooLarge = gz.tooLarge();
  }
  if (ok) return ArchiveResult::Ok;
  fs::remove(outPath, ec);
  if (tooLarge) {
    setError(error, "archive larger than " + std::to_string(maxBytes) + " bytes");
    return ArchiveResult::TooLarge;
  }
  setError(error, "cannot write " + outPath);
  return ArchiveResult::Failed;
}

std::mutex gHeldMu;
std::set<std::string> gHeld;

bool held(const std::string &name) {
  std::lock_guard<std::mutex> lk(gHeldMu);
  return gHeld.count(name) > 0;
}

} // namespace

ArchiveResult writeIncidentArchive(const std::string &incidentDir, const std::string &outPath, uint64_t maxBytes,
                                   std::string *error) {
  try {
    return writeIncidentArchiveImpl(incidentDir, outPath, maxBytes, error);
  } catch (const std::exception &e) {
    std::error_code ec;
    fs::remove(outPath, ec);
    setError(error, e.what());
    return ArchiveResult::Failed;
  }
}

std::vector<std::string> pendingUploads(const std::string &incidentsDir, const std::string &markerDir) {
  std::vector<std::string> out;
  try {
    std::error_code ec;
    std::vector<fs::directory_entry> incidents;
    for (fs::directory_iterator it(incidentsDir, ec), end; !ec && it != end; it.increment(ec)) {
      const std::string name = it->path().filename().string();
      if (name.rfind(kPrefix, 0) == 0 && it->is_directory(ec) && !held(name)) incidents.push_back(*it);
    }
    std::vector<fs::path> markers;
    ec.clear();
    for (fs::directory_iterator it(markerDir, ec), end; !ec && it != end; it.increment(ec)) markers.push_back(it->path());
    for (const auto &m : markers) {
      if (!fs::exists(fs::path(incidentsDir) / m.filename(), ec)) fs::remove(m, ec);
    }
    std::sort(incidents.begin(), incidents.end(), [](const auto &a, const auto &b) {
      std::error_code e1, e2;
      return a.last_write_time(e1) < b.last_write_time(e2);
    });
    for (const auto &e : incidents) {
      if (!fs::exists(fs::path(markerDir) / e.path().filename(), ec)) out.push_back(e.path().string());
    }
  } catch (const std::exception &) {
    out.clear();
  }
  return out;
}

void markUploaded(const std::string &markerDir, const std::string &incidentDir) {
  try {
    std::error_code ec;
    fs::create_directories(markerDir, ec);
    std::ofstream(fs::path(markerDir) / dirPath(incidentDir).filename());
  } catch (const std::exception &) {
  }
}

void holdUpload(const std::string &incidentDir) {
  std::lock_guard<std::mutex> lk(gHeldMu);
  gHeld.insert(dirPath(incidentDir).filename().string());
}

void releaseUpload(const std::string &incidentDir) {
  std::lock_guard<std::mutex> lk(gHeldMu);
  gHeld.erase(dirPath(incidentDir).filename().string());
}

} // namespace rnti
