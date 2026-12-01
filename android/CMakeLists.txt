cmake_minimum_required(VERSION 3.13)
project(rnti CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(CORE_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../cpp/core)

add_library(rnti SHARED
  src/main/cpp/ThreadInspectorJni.cpp
  ${CORE_DIR}/Analysis.cpp
  ${CORE_DIR}/EventRing.cpp
  ${CORE_DIR}/Export.cpp
  ${CORE_DIR}/IncidentController.cpp
  ${CORE_DIR}/IncidentUpload.cpp
  ${CORE_DIR}/IncidentWriter.cpp
  ${CORE_DIR}/Inspector.cpp
  ${CORE_DIR}/Recorder.cpp
  ${CORE_DIR}/ThreadCpu.cpp
  ${CORE_DIR}/TurboModuleTracker.cpp
  ${CORE_DIR}/Watchdog.cpp
  ${CMAKE_CURRENT_SOURCE_DIR}/../cpp/rn/RntiFabric.cpp
  ${CMAKE_CURRENT_SOURCE_DIR}/../cpp/rn/RntiPerfLogger.cpp
)
find_package(ReactAndroid REQUIRED CONFIG)
find_package(fbjni REQUIRED CONFIG)
# Prefab omits this header-only interface that TurboModulePerfLogger.h includes.
target_include_directories(rnti PRIVATE ${CORE_DIR} ${CMAKE_CURRENT_SOURCE_DIR}/../cpp/rn
  ${REACT_NATIVE_DIR}/ReactCommon/reactperflogger)
include(${REACT_NATIVE_DIR}/ReactAndroid/cmake-utils/folly-flags.cmake)
target_compile_options(rnti PRIVATE -Wall -O2 -fvisibility=hidden ${folly_FLAGS})
# 16 KB pages: Android 15+ devices and Google Play require this alignment.
target_link_options(rnti PRIVATE -Wl,-z,max-page-size=16384)
target_link_libraries(rnti log z ReactAndroid::reactnative ReactAndroid::jsi fbjni::fbjni)
