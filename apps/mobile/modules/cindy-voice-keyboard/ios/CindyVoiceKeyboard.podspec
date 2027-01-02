Pod::Spec.new do |s|
  s.name = 'CindyVoiceKeyboard'
  s.version = '0.1.0'
  s.summary = 'Host-side App Group IPC, Darwin notifications, and background audio keep-alive for the Cindy iOS voice keyboard extension.'
  s.description = s.summary
  s.license = { :type => 'Apache-2.0' }
  s.author = 'Cindy'
  s.homepage = 'https://github.com/makecindy/cindy'
  s.source = { git: s.homepage }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFoundation', 'UIKit'
  s.source_files = '**/*.swift'
end
