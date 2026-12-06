import example.OrderSummary;

public final class LifecycleAssertions {
  public static void main(String[] args) {
    OrderSummary summary = new OrderSummary();
    boolean a = false;
    try {
      if (summary.orderCount("missing") != 0) throw new AssertionError("Missing customer count");
    } catch (NullPointerException expected) {
      a = true;
    }
    boolean b = summary.billableTotal("known") != 10;
    boolean normal = summary.orderCount("known") == 2;
    if (!normal) throw new AssertionError("Known customer order count");
    System.out.println("A=" + a + ";B=" + b + ";normal=" + normal);
  }
}
