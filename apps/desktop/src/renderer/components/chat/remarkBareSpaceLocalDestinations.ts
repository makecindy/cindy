import type { Root } from 'mdast';
import type { Plugin } from 'unified';
import { recoverBareSpaceLocalDestinations } from '../../../shared/bareSpaceLocalImages';

const remarkBareSpaceLocalDestinations: Plugin<[], Root> = () => {
  return (tree, file) => {
    recoverBareSpaceLocalDestinations(tree, String(file));
  };
};

export default remarkBareSpaceLocalDestinations;
