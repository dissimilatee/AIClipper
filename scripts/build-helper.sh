#!/bin/bash
# Собирает вспомогательную утилиту поиска лиц (Apple Vision). Нужны Xcode Command Line Tools.
set -e
cd "$(dirname "$0")/.."
mkdir -p bin
if [ bin/facetrack -nt helper/facetrack.swift ]; then exit 0; fi
swiftc -O -target arm64-apple-macos12 helper/facetrack.swift -o bin/facetrack
echo "built bin/facetrack"
