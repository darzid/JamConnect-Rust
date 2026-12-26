cmake_minimum_required(VERSION 3.22.1)
project(jamconnect_oboe_testapp LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_library(jamconnect_oboe SHARED
    dsp_engine.cpp
    oboe_engine.cpp
    jni_bridge.cpp
)

find_package(oboe REQUIRED CONFIG)

target_link_libraries(jamconnect_oboe PRIVATE
    oboe::oboe
    log
)
