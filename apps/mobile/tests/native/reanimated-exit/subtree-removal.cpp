#include <fbjni/fbjni.h>
#include <hermes/hermes.h>
#include <reanimated/LayoutAnimations/LayoutAnimationsProxy.h>

#include <cstdio>
#include <stdexcept>

#ifndef NDEBUG
#error This regression must run with Release assertions disabled
#endif

using namespace reanimated;

static void require(bool condition, const char *message) {
  if (!condition) {
    throw std::runtime_error(message);
  }
}

static std::shared_ptr<LightNode> view(LayoutAnimationsProxy &proxy, Tag tag) {
  auto node = std::make_shared<LightNode>();
  node->current.tag = tag;
  node->current.componentName = "View";
  proxy.lightNodes_[tag] = node;
  return node;
}

static void checkRemoval(jsi::Runtime &runtime, bool attached, bool animated) {
  auto manager = std::make_shared<LayoutAnimationsManager>();
  auto context = std::make_shared<ContextContainer>();
  LayoutAnimationsProxy proxy(1, {
      .layoutAnimationsManager = manager, .contextContainer = context, .uiRuntime = runtime});
  auto host = view(proxy, 1);
  auto root = view(proxy, 2);
  auto child = view(proxy, 3);
  host->children = {root};
  root->parent = attached ? host : std::make_shared<LightNode>();
  root->children = {child};
  child->parent = root;
  const auto exit = LayoutAnimationType::EXITING;
  if (animated) {
    auto config = Serializable::undefined();
    manager->configureAnimationBatch({{2, exit, config, {}}, {3, exit, config, {}}});
    manager->setShouldAnimateExiting(3, true);
  }
  auto configLock = manager->lockAndFlushConfigUpdates();
  TransactionMeta tx;
  proxy.updateLightTree({1, *context}, {
      ShadowViewMutation::RemoveMutation(1, root->current, 0),
      ShadowViewMutation::RemoveMutation(2, child->current, 0),
      ShadowViewMutation::DeleteMutation(child->current),
      ShadowViewMutation::DeleteMutation(root->current)}, tx);
  require(tx.teardownMutations.empty(), "ordinary views do not defer teardown");
  if (attached && animated) {
    require(tx.exiting.size() == 2 && tx.filteredMutations.empty(), "attached exits stay mounted");
    for (const auto &animation : tx.exiting) {
      proxy.startExitingAnimation(animation.node, animation.config);
    }
    proxy.flushLayoutAnimationOperations();
    require(proxy.endLayoutAnimation(3, true).has_value(), "child exit completes");
    proxy.flushCompletedRemovals(tx.filteredMutations);
    require(proxy.endLayoutAnimation(2, true).has_value(), "root exit completes");
  } else {
    require(tx.exiting.empty(), "detached or unconfigured subtree queued an exit");
  }
  proxy.flushCompletedRemovals(tx.filteredMutations);
  proxy.flushCompletedRemovals(tx.filteredMutations);
  const auto &mutations = tx.filteredMutations;
  require(mutations.size() == (attached ? 4 : 3), "unexpected or duplicate teardown");
  auto check = [&](size_t position, ShadowViewMutation::Type type, Tag tag, Tag parent) {
    const auto &m = mutations.at(position);
    require(m.type == type && m.oldChildShadowView.tag == tag, "wrong mutation order or target");
    if (type == ShadowViewMutation::Remove) {
      require(m.parentTag == parent && m.index == 0, "wrong host removal");
    }
  };
  check(0, ShadowViewMutation::Remove, 3, 2);
  check(1, ShadowViewMutation::Delete, 3, 0);
  if (attached) {
    check(2, ShadowViewMutation::Remove, 2, 1);
  }
  check(mutations.size() - 1, ShadowViewMutation::Delete, 2, 0);
  require(root->state == ExitingState::TORN_DOWN && child->state == ExitingState::TORN_DOWN, "nodes retained");
  require(!proxy.isLightNodeMapped(root) && !proxy.isLightNodeMapped(child), "stale node mapping");
  require(!manager->getLayoutAnimationConfig(2, exit) && !manager->getLayoutAnimationConfig(3, exit), "stale config");
}

extern "C" JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM *vm, void *) {
  return facebook::jni::initialize(vm, [] {});
}

extern "C" JNIEXPORT jint JNICALL Java_SubtreeRemovalTest_run(JNIEnv *, jclass) {
  try {
    auto runtime = facebook::hermes::makeHermesRuntime();
    runtime->evaluateJavaScript(std::make_shared<jsi::StringBuffer>(
        "globalThis.global = globalThis; globalThis.LayoutAnimationsManager = {start() {}};"), "test.js");
    for (bool attached : {false, true}) {
      for (bool animated : {false, true}) {
        checkRemoval(*runtime, attached, animated);
      }
    }
    return 0;
  } catch (const std::exception &error) {
    std::fprintf(stderr, "%s\n", error.what());
    return 1;
  }
}
