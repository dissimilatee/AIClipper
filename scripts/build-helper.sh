#!/bin/bash
# Собирает вспомогательные утилиты (Swift). Нужны Xcode Command Line Tools.
set -e
cd "$(dirname "$0")/.."
mkdir -p bin
# поиск лиц (Apple Vision) и текст из PDF с правилами кампании (PDFKit)
for name in facetrack pdftext; do
  if [ bin/$name -nt helper/$name.swift ]; then continue; fi
  swiftc -O -target arm64-apple-macos12 helper/$name.swift -o bin/$name
  echo "built bin/$name"
done
