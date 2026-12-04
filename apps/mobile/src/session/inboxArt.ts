// Metro resolves bundled images from literal require paths.
export const inboxArt = {
  coffee: {
    light: {
      entry: require('../../../../packages/maker-shared/inbox-art/coffee-light-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/coffee-light-still.webp') as number,
    },
    dark: {
      entry: require('../../../../packages/maker-shared/inbox-art/coffee-dark-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/coffee-dark-still.webp') as number,
    },
  },
  sun: {
    light: {
      entry: require('../../../../packages/maker-shared/inbox-art/sun-light-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/sun-light-still.webp') as number,
    },
    dark: {
      entry: require('../../../../packages/maker-shared/inbox-art/sun-dark-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/sun-dark-still.webp') as number,
    },
  },
  moon: {
    light: {
      entry: require('../../../../packages/maker-shared/inbox-art/moon-light-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/moon-light-still.webp') as number,
    },
    dark: {
      entry: require('../../../../packages/maker-shared/inbox-art/moon-dark-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/moon-dark-still.webp') as number,
    },
  },
  sprout: {
    light: {
      entry: require('../../../../packages/maker-shared/inbox-art/sprout-light-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/sprout-light-still.webp') as number,
    },
    dark: {
      entry: require('../../../../packages/maker-shared/inbox-art/sprout-dark-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/sprout-dark-still.webp') as number,
    },
  },
  armchair: {
    light: {
      entry: require('../../../../packages/maker-shared/inbox-art/armchair-light-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/armchair-light-still.webp') as number,
    },
    dark: {
      entry: require('../../../../packages/maker-shared/inbox-art/armchair-dark-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/armchair-dark-still.webp') as number,
    },
  },
  music: {
    light: {
      entry: require('../../../../packages/maker-shared/inbox-art/music-light-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/music-light-still.webp') as number,
    },
    dark: {
      entry: require('../../../../packages/maker-shared/inbox-art/music-dark-entry.webp') as number,
      still: require('../../../../packages/maker-shared/inbox-art/music-dark-still.webp') as number,
    },
  },
} as const;
