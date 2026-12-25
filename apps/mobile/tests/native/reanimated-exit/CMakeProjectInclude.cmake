function(add_reanimated_exit_test)
  find_package(hermes-engine REQUIRED CONFIG)
  add_library(reanimated_exit_test SHARED EXCLUDE_FROM_ALL
    "${CMAKE_CURRENT_FUNCTION_LIST_DIR}/subtree-removal.cpp"
    $<FILTER:$<TARGET_OBJECTS:reanimated>,EXCLUDE,OnLoad.cpp.o$>)
  set_target_properties(reanimated_exit_test PROPERTIES
    LIBRARY_OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/subtree-test")
  target_include_directories(reanimated_exit_test PRIVATE
    $<TARGET_PROPERTY:reanimated,INCLUDE_DIRECTORIES>)
  target_link_libraries(reanimated_exit_test PRIVATE
    $<TARGET_PROPERTY:reanimated,LINK_LIBRARIES> hermes-engine::hermesvm)
endfunction()

cmake_language(DEFER CALL add_reanimated_exit_test)
