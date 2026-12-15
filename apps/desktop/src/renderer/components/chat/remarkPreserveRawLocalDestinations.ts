import type { Definition, Image, ImageReference, Link, Root } from 'mdast';
import type { Plugin } from 'unified';
import { visit } from 'unist-util-visit';

export const RAW_LOCAL_IMAGE_SRC_PROP = 'data-cindy-raw-local-image-src';
export const RAW_LOCAL_LINK_HREF_PROP = 'data-cindy-raw-local-link-href';
export const RAW_IMAGE_TARGET_PROP = 'data-cindy-image-target';

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_ABSOLUTE_PATH_RE = /^[A-Za-z]:[\\/]/;

function isLocalDestination(url: string): boolean {
  return (
    WINDOWS_ABSOLUTE_PATH_RE.test(url) ||
    url.startsWith('file://') ||
    !URL_SCHEME_RE.test(url)
  );
}

const remarkPreserveRawLocalDestinations: Plugin<[], Root> = () => {
  return (tree) => {
    const definitions = new Map<string, Definition>();
    visit(tree, 'definition', (node) => {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
    });
    visit(tree, ['image', 'imageReference', 'link'], (node) => {
      const typed = node as Image | ImageReference | Link;
      const target: Definition | Image | Link | undefined =
        node.type === 'imageReference' ? definitions.get(node.identifier) : (typed as Image | Link);
      if (!target) return;
      const isImage = node.type === 'image' || node.type === 'imageReference';
      const hostlessImage =
        isImage && (target.url.startsWith('xdt-image:///') || target.url.startsWith('xdt-file:///'));
      const local = hostlessImage || isLocalDestination(target.url);
      if (!isImage && !local) return;

      typed.data = {
        ...typed.data,
        hProperties: {
          ...(typed.data?.hProperties ?? {}),
          ...(local ? { [isImage ? RAW_LOCAL_IMAGE_SRC_PROP : RAW_LOCAL_LINK_HREF_PROP]: target.url } : {}),
          ...(isImage ? { [RAW_IMAGE_TARGET_PROP]: target.url } : {}),
        },
      };
    });
  };
};

export default remarkPreserveRawLocalDestinations;
