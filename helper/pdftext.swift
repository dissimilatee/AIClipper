// Текст из PDF (правила кампании) через системный PDFKit. Использование: pdftext файл.pdf
import Foundation
import PDFKit

guard CommandLine.arguments.count > 1, let doc = PDFDocument(url: URL(fileURLWithPath: CommandLine.arguments[1])) else {
  FileHandle.standardError.write("cannot open pdf\n".data(using: .utf8)!)
  exit(1)
}
var out = ""
for i in 0..<doc.pageCount {
  if let s = doc.page(at: i)?.string { out += s + "\n\n" }
}
print(out)
