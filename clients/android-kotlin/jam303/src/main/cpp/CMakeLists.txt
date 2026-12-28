cmake_minimum_required(VERSION 3.22.1)
project(jamconnect_jam303 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_library(jamconnect_jam303 SHARED
    jam303_dsp.cpp
    jam303_oboe_engine.cpp
    jam303_jni.cpp
)

find_package(oboe REQUIRED CONFIG)

target_link_libraries(jamconnect_jam303 PRIVATE
    oboe::oboe
    log
)
