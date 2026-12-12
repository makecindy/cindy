Pod::Spec.new do |s|
  s.name = 'CindyShortcuts'
  s.version = '0.1.0'
  s.summary = 'Native bridge and App Group catalog for iOS App Intents, Shortcuts, and Action Button controls.'
  s.description = s.summary
  s.license = { :type => 'Apache-2.0' }
  s.author = 'Cindy'
  s.homepage = 'https://github.com/makecindy/cindy'
  s.source = { git: s.homepage }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'Expo'
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AppIntents', 'WidgetKit'
  s.source_files = '**/*.swift'
end
