import type { Root } from 'mdast';
import type { Plugin } from 'unified';
import { recoverBareSpaceLocalImages } from '../../../shared/bareSpaceLocalImages';

const remarkBareSpaceLocalImages: Plugin<[], Root> = () => {
  return (tree, file) => {
    recoverBareSpaceLocalImages(tree, String(file));
  };
};

export default remarkBareSpaceLocalImages;
