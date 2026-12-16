require 'tmpdir'

udid, language = ARGV
build_only = ARGV == ['--build-only']
unless build_only || (ARGV.length == 2 && udid.match?(/\A[0-9a-f-]{36}\z/i) && %w[en zh-Hans].include?(language))
  abort "Usage: ruby #{$PROGRAM_NAME} <watch-simulator-udid> <zh-Hans|en> | --build-only (requires Xcode and xcodeproj)"
end

require_relative 'generate'

destination = build_only ? 'generic/platform=watchOS Simulator' : "platform=watchOS Simulator,id=#{udid}"
command = [
  'xcodebuild', build_only ? 'build-for-testing' : 'test',
  '-project', 'CindyWatchHarness.xcodeproj', '-scheme', 'CindyWatch',
  '-destination', destination, '-derivedDataPath', 'DerivedData',
  '-parallel-testing-enabled', 'NO', 'CODE_SIGN_IDENTITY=-'
]
exec(*command) if build_only

run = Dir.mktmpdir("#{language}-#{udid}-", Dir.pwd)
result = File.join(run, 'Tests.xcresult')
puts "Watch UI test results in #{run}"
passed = system(*command, '-testLanguage', language, '-resultBundlePath', result)
exported = system('xcrun', 'xcresulttool', 'export', 'attachments', '--path', result, '--output-path', File.join(run, 'screenshots'))
exit(passed && exported ? 0 : 1)
