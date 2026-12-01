#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace rnti {

enum class ArchiveResult { Ok, TooLarge, Failed };

// Entries sit under the folder's own name, so unpacking into rnti-incidents/ matches `rnti pull`.
ArchiveResult writeIncidentArchive(const std::string &incidentDir, const std::string &outPath, uint64_t maxBytes,
                                   std::string *error = nullptr);

// Oldest first; skips held and marked incidents and drops markers whose incident is gone.
std::vector<std::string> pendingUploads(const std::string &incidentsDir, const std::string &markerDir);

void markUploaded(const std::string &markerDir, const std::string &incidentDir);

// In-process: an incident is held from before its folder appears until the platform finishes it.
void holdUpload(const std::string &incidentDir);
void releaseUpload(const std::string &incidentDir);

} // namespace rnti
