package example;

public final class OrderSummary {
  public int itemCount(String customer) {
    int count = 0;
    for (String item : new OrderService().findOrders(customer)) count++;
    return count;
  }
}
