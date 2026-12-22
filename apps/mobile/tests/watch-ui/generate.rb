require 'xcodeproj'
require 'fileutils'

dir = File.join(__dir__, 'artifacts')
FileUtils.mkdir_p(dir)
Dir.chdir(dir)
out = 'CindyWatchHarness.xcodeproj'
mobile = '../../..'
watch = "#{mobile}/plugins/watch-voice"
core = %w[HostContract TaskCore VoiceCodec VoiceSessionState VoiceStandalone].map do |name|
  "#{mobile}/modules/cindy-watch-voice/ios/CindyWatch#{name}.swift"
end
bundle = 'app.cindy.watchharness'
project = Xcodeproj::Project.new(out)
common = {
  'SDKROOT' => 'watchos', 'SWIFT_VERSION' => '5.9', 'WATCHOS_DEPLOYMENT_TARGET' => '10.0',
  'TARGETED_DEVICE_FAMILY' => '4', 'GENERATE_INFOPLIST_FILE' => 'YES',
  'CURRENT_PROJECT_VERSION' => '1', 'MARKETING_VERSION' => '1.0'
}
app = project.new_target(:application, 'CindyWatch', :watchos, '10.0')
widgets = project.new_target(:app_extension, 'CindyWatchWidgets', :watchos, '10.0')
tests = project.new_target(:ui_test_bundle, 'CindyWatchUITests', :watchos, '10.0')
add = lambda { |target, files| target.add_file_references(files.map { |f| project.new_file(f) }) }
complication = "#{watch}/CindyWatchComplication.swift"
add.call(app, Dir["#{watch}/*.swift"].sort - [complication] + core)
add.call(widgets, [complication, "#{watch}/WatchComplicationStore.swift"])
add.call(tests, ['../CindyWatchUITests.swift'])
regions = Dir["#{watch}/*.lproj"].sort
%w[Localizable.strings AppShortcuts.strings].each do |name|
  group = project.main_group.new_variant_group(name)
  regions.each do |region|
    ref = group.new_file("#{region}/#{name}")
    ref.name = File.basename(region, '.lproj')
  end
  app.resources_build_phase.add_file_reference(group)
  if name == 'Localizable.strings'
    widgets.resources_build_phase.add_file_reference(group)
    tests.resources_build_phase.add_file_reference(group)
  end
end
project.root_object.known_regions = regions.map { |d| File.basename(d, '.lproj') } + ['Base']
settings = {
  app => {
    'PRODUCT_BUNDLE_IDENTIFIER' => bundle, 'INFOPLIST_KEY_WKApplication' => 'YES', 'INFOPLIST_KEY_WKWatchOnly' => 'YES',
    'INFOPLIST_KEY_CFBundleDisplayName' => 'Cindy', 'INFOPLIST_KEY_NSHealthShareUsageDescription' => 'Shown only in your morning briefing.',
    'INFOPLIST_KEY_NSMicrophoneUsageDescription' => 'Voice chat.', 'CODE_SIGN_ENTITLEMENTS' => '../app.entitlements'
  },
  widgets => {
    'PRODUCT_BUNDLE_IDENTIFIER' => "#{bundle}.widgets", 'GENERATE_INFOPLIST_FILE' => 'NO',
    'INFOPLIST_FILE' => '../widgets.plist', 'APPLICATION_EXTENSION_API_ONLY' => 'YES', 'SKIP_INSTALL' => 'YES'
  },
  tests => { 'PRODUCT_BUNDLE_IDENTIFIER' => "#{bundle}.uitests", 'TEST_TARGET_NAME' => 'CindyWatch' }
}
settings.each { |target, extra| target.build_configurations.each { |c| c.build_settings.merge!(common).merge!(extra) } }
app.add_dependency(widgets)
embed = app.new_copy_files_build_phase('Embed Extensions')
embed.symbol_dst_subfolder_spec = :plug_ins
embed.add_file_reference(widgets.product_reference)
tests.add_dependency(app)
project.save
scheme = Xcodeproj::XCScheme.new
scheme.add_build_target(app)
scheme.add_test_target(tests)
scheme.set_launch_target(app)
scheme.save_as(out, 'CindyWatch')
