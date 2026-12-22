Pod::Spec.new do |s|
  s.name = 'CindyWatchVoice'
  s.version = '0.1.0'
  s.summary = 'Cindy Apple Watch realtime voice WatchConnectivity bridge and shared codec/state core.'
  s.license = { :type => 'Apache-2.0' }
  s.author = 'Cindy'
  s.homepage = 'https://github.com/makecindy/cindy'
  s.source = { git: s.homepage }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'WatchConnectivity', 'Foundation'
  s.source_files = '**/*.swift'
end
