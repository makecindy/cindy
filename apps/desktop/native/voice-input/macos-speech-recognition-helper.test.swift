func validateSpeechMerger() {
  typealias Piece = SpeechPiece
  var checks = 0
  func check(_ name: String, _ snapshot: TranscriptSnapshot, _ expected: String) {
    checks += 1
    if snapshot.text != expected { print("\(name) expected [\(expected)] got [\(snapshot.text)]") }
  }

  for split in [1.0, 2.0, 3.0] {
    for finalized in [true, false] {
      var merge = SpeechTranscriptMerger()
      let live = Piece(lane: .live, isFinal: finalized, text: "明天上午开会", start: 0, end: 4)
      check("initial live", merge.add(live), live.text)
      let prefix = Piece(lane: .accurate, isFinal: true, text: "明天", start: 0, end: split)
      check("split \(split) final \(finalized)", merge.add(prefix), live.text)
      let tail = Piece(lane: .accurate, isFinal: true, text: "早上开会。", start: split, end: 4)
      check("accurate correction", merge.add(tail), "明天早上开会。")
      check("late already-covered live", merge.add(live), "明天早上开会。")
    }
  }

  var aligned = SpeechTranscriptMerger()
  _ = aligned.add(Piece(lane: .live, isFinal: true, text: "会议", start: 0, end: 1))
  _ = aligned.add(Piece(lane: .live, isFinal: false, text: "改到周五", start: 1, end: 4))
  check("aligned", aligned.add(Piece(lane: .accurate, isFinal: true, text: "例会", start: 0, end: 1)), "例会改到周五")
  check("second split", aligned.add(Piece(lane: .accurate, isFinal: true, text: "改到", start: 1, end: 3)), "例会改到周五")
  check("advancing live", aligned.add(Piece(lane: .live, isFinal: false, text: "改到周五上午", start: 1, end: 5)), "例会改到周五上午")
  check("aligned again", aligned.add(Piece(lane: .accurate, isFinal: true, text: "周五早上", start: 3, end: 5)), "例会改到周五早上")
  check("next sentence", aligned.add(Piece(lane: .live, isFinal: false, text: "。带电脑", start: 5, end: 7)), "例会改到周五早上。带电脑")

  var multiple = SpeechTranscriptMerger()
  _ = multiple.add(Piece(lane: .live, isFinal: true, text: "Bring ", start: 0, end: 1))
  _ = multiple.add(Piece(lane: .live, isFinal: true, text: "your laptop", start: 1, end: 4))
  _ = multiple.add(Piece(lane: .live, isFinal: false, text: " tomorrow", start: 4, end: 5))
  check("spans segments", multiple.add(Piece(lane: .accurate, isFinal: true, text: "Bring your", start: 0, end: 3)), "Bring your laptop tomorrow")
  check("gap", multiple.add(Piece(lane: .accurate, isFinal: true, text: " computer", start: 3, end: 4)), "Bring your computer tomorrow")

  var late = SpeechTranscriptMerger()
  _ = late.add(Piece(lane: .accurate, isFinal: true, text: "会议", start: 0, end: 1))
  _ = late.add(Piece(lane: .accurate, isFinal: true, text: "改到", start: 1, end: 3))
  check("accurate ahead", late.add(Piece(lane: .live, isFinal: false, text: "改到周五", start: 1, end: 4)), "会议改到周五")
  _ = late.add(Piece(lane: .live, isFinal: false, text: "带电脑", start: 4, end: 6))
  check("late final", late.add(Piece(lane: .live, isFinal: true, text: "改到周五", start: 1, end: 4)), "会议改到周五带电脑")
  check("late correction", late.add(Piece(lane: .accurate, isFinal: true, text: "周六", start: 3, end: 4)), "会议改到周六带电脑")

  var split = SpeechTranscriptMerger()
  let initial = split.add(Piece(lane: .live, isFinal: false, text: "明天上午开会", start: 0, end: 4))
  let short = split.add(Piece(lane: .live, isFinal: true, text: "明天", start: 0, end: 1))
  check("split preview", short, "明天上午开会")
  if short.submission != "明天" { print("preview leaked into submission") }
  let event = short.transcriptEvent(sessionId: "split")
  if event["text"] as? String != "明天上午开会" || event["submissionText"] as? String != "明天" {
    print("stream lost the submission boundary")
  }
  check("empty accurate", split.add(Piece(lane: .accurate, isFinal: true, text: "", start: 0, end: 1)), "明天上午开会")
  let revised = split.add(Piece(lane: .live, isFinal: false, text: "下午开会", start: 1, end: 4))
  check("tail revised", revised, "明天下午开会")
  if revised.transcriptEvent(sessionId: "split")["submissionText"] != nil { print("stale preview boundary") }
  var stream = SpeechTranscriptStream()
  if !stream.update(initial) { print("initial snapshot missing") }
  var cancelled = stream
  cancelled.close()
  if cancelled.update(short) { print("cancelled session emitted") }
  stream.finishInput()
  if !stream.update(short) || stream.update(short) { print("split while finishing must emit once") }
  var timedOut = stream
  if timedOut.close() != "明天" || timedOut.update(revised) { print("late revision after timeout") }
  if !stream.update(revised) || stream.close() != "明天下午开会" { print("lost revision while finishing") }
  let first = Piece(lane: .accurate, isFinal: true, text: "明天", start: 0, end: 1)
  _ = split.add(first)
  check("duplicate aligned", split.add(first), "明天下午开会")
  var duplicate = SpeechTranscriptMerger()
  _ = duplicate.add(first)
  check("duplicate buffered", duplicate.add(first), "明天")
  check("repeated words", duplicate.add(Piece(lane: .accurate, isFinal: true, text: "明天", start: 1, end: 2)), "明天明天")
  var rewrite = SpeechTranscriptMerger()
  _ = rewrite.add(Piece(lane: .live, isFinal: false, text: "好好好", start: 0, end: 4))
  check("shorter same interval", rewrite.add(Piece(lane: .live, isFinal: true, text: "好", start: 0, end: 4)), "好")

  var single = SpeechTranscriptMerger()
  _ = single.add(Piece(lane: .only, isFinal: false, text: "十点三十", start: 0, end: 2))
  check("single correction", single.add(Piece(lane: .only, isFinal: true, text: "10:30", start: 0, end: 2)), "10:30")
  check("single next", single.add(Piece(lane: .only, isFinal: false, text: "见", start: 2, end: 3)), "10:30见")
  print("checked \(checks) snapshots")
  checkOrders()
}

private func checkOrders() {
  let words = ["明天", "上午", "开会", "带", "电脑"]
  var steps = 0
  var failures = 0
  func step(_ state: SpeechTranscriptMerger, live: Int, accurate: Int) {
    for lane in [SpeechPiece.Lane.live, .accurate] {
      let start = lane == .live ? live : accurate
      if start == words.count { continue }
      for end in (start + 1)...words.count {
        let left = lane == .live ? end : live
        let right = lane == .accurate ? end : accurate
        let expected = words.prefix(max(left, right)).joined()
        var next = state
        for isFinal in (lane == .live ? [false, true] : [true]) {
          let piece = SpeechPiece(lane: lane, isFinal: isFinal, text: words[start..<end].joined(), start: Double(start), end: Double(end))
          let result = next.add(piece)
          steps += 1
          if result.text != expected {
            failures += 1
            if failures <= 3 { print("failure \(piece) \(result.text) != \(expected)") }
          }
        }
        step(next, live: left, accurate: right)
      }
    }
  }
  step(SpeechTranscriptMerger(), live: 0, accurate: 0)
  print("orders \(steps) mismatches \(failures)")
}
