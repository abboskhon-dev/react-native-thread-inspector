require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

Pod::Spec.new do |s|
  s.name         = "ThreadInspector"
  s.version      = package["version"]
  s.summary      = package["description"]
  s.homepage     = package["homepage"]
  s.license      = package["license"]
  s.authors      = package["author"]

  s.platforms    = { :ios => min_ios_version_supported }
  s.source       = { :git => "https://github.com/abboskhon-dev/react-native-thread-inspector.git", :tag => "v#{s.version}" }

  s.source_files = "ios/**/*.{h,m,mm,cpp,swift}", "cpp/core/**/*.{h,cpp}", "cpp/rn/**/*.{h,cpp}"
  s.public_header_files = "ios/RNThreadInspector.h"
  s.swift_version = "5.9"
  s.private_header_files = "ios/ThreadInspector.h", "cpp/core/**/*.h", "cpp/rn/**/*.h"
  s.pod_target_xcconfig = {
    "HEADER_SEARCH_PATHS" => "\"$(PODS_TARGET_SRCROOT)/cpp/core\" \"$(PODS_TARGET_SRCROOT)/cpp/rn\"",
    "CLANG_CXX_LANGUAGE_STANDARD" => "c++20",
    "DEFINES_MODULE" => "YES",
  }

  s.libraries = "z"

  s.resource_bundles = { "ThreadInspector_privacy" => ["ios/PrivacyInfo.xcprivacy"] }

  install_modules_dependencies(s)
end
