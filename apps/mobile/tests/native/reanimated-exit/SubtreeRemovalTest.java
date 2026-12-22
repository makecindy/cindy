public class SubtreeRemovalTest {
  private static native int run();

  public static void main(String[] args) {
    System.load(args[0]);
    int result = run();
    if (result == 0) {
      System.out.println("PASS: all four Release subtree-removal transactions");
    }
    System.exit(result);
  }
}
