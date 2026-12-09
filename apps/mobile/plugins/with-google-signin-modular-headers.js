const { withPodfile } = require("@expo/config-plugins");

const PODS = [
  "pod 'GoogleUtilities', :modular_headers => true",
  "pod 'RecaptchaInterop', :modular_headers => true",
];

module.exports = function withGoogleSigninModularHeaders(config) {
  return withPodfile(config, (podfileConfig) => {
    let contents = podfileConfig.modResults.contents;
    if (!contents.includes(PODS[0])) {
      contents = contents.replace(
        /use_expo_modules!/,
        `use_expo_modules!\n  ${PODS.join("\n  ")}`,
      );
      podfileConfig.modResults.contents = contents;
    }
    return podfileConfig;
  });
};
