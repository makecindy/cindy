const fs = require('node:fs');
const path = require('node:path');

// Keep Expo's app-group/launch contract; format policy lives in one Swift unit.
function patchIncomingShareFormats(source) {
  const replace = (from, to) => {
    if (source.split(from).length !== 2) throw new Error('expo-sharing input contract changed');
    return source.replace(from, to);
  };
  source = replace('import UniformTypeIdentifiers', 'import UniformTypeIdentifiers\nimport ImageIO');
  const start = source.indexOf('  private func parseProvider(');
  const end = source.indexOf('  // MARK: - File Management', start);
  if (start < 0 || end < 0) throw new Error('expo-sharing provider contract changed');
  source = source.slice(0, start) + fs.readFileSync(path.join(__dirname, 'incoming-share-formats.swift'), 'utf8') + '\n' + source.slice(end);
  source = replace('    Task {', `    guard items.reduce(0, { $0 + ($1.attachments?.count ?? 0) }) <= 20 else {
      showShareFeedback(received: false, tooMany: true)
      return
    }
    Task {`);
  source = replace('      guard let attachments = item.attachments else { continue }', `      let attachments = item.attachments ?? []
      let firstResult = results.count`);
  source = replace('    }\n\n    return results', `      if let text = item.attributedContentText?.string, !text.isEmpty,
         !results.dropFirst(firstResult).contains(where: { $0.value == text || $0.value.components(separatedBy: "\\n").contains(text) }) {
        results.append(SharePayload(type: .text, value: text, mimeType: "text/plain", metadata: nil))
      }
    }

    return results`);
  source = replace('          results.append(payload)\n        }', `          results.append(payload)
        } else if self.isAuxiliaryUnsupportedProvider(provider) {
          continue
        } else {
          // Do not silently deliver a subset. The source app still owns the inputs.
          self.cleanupSharedPayloads(results)
          return []
        }`);
  source = replace('    let fileName = url.lastPathComponent.isEmpty ? UUID().uuidString : url.lastPathComponent', `    guard url.isFileURL else { return nil }
    let access = url.startAccessingSecurityScopedResource()
    defer { if access { url.stopAccessingSecurityScopedResource() } }
    let initialValues = try? url.resourceValues(forKeys: [.isDirectoryKey])
    if initialValues?.isDirectory == true {
      var result: SharePayload?
      var error: NSError?
      NSFileCoordinator().coordinate(readingItemAt: url, options: .forUploading, error: &error) { archive in
        result = self.copyAndProcessFile(url: archive, type: .file)
      }
      return error == nil ? result : nil
    }
    let rawName = url.lastPathComponent
    let fileName = rawName.isEmpty || rawName == "." || rawName == ".." ? UUID().uuidString : rawName`);
  source = replace(`      try FileManager.default.copyItem(at: url, to: destinationURL)
    } catch {
      print("Error copying file: \\(error)")
      return nil
    }`, `      var coordError: NSError?
      var copyError: Error?
      var copied = false
      // Coordinate reads so iCloud Drive / FileProvider items materialize before copying.
      NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordError) { coordinatedURL in
        do {
          copied = try Self.copyRegularFile(from: coordinatedURL, to: destinationURL)
        } catch {
          copyError = error
        }
      }
      if !copied && (coordError != nil || copyError != nil) {
        copied = try Self.copyRegularFile(from: url, to: destinationURL)
      }
      guard copied else {
        try? FileManager.default.removeItem(at: directory)
        return nil
      }
    } catch {
      try? FileManager.default.removeItem(at: directory)
      NSLog("[CindyShare] copy failed (%ld)", (error as NSError).code)
      return nil
    }`);
  return source;
}
module.exports = { patchIncomingShareFormats };
