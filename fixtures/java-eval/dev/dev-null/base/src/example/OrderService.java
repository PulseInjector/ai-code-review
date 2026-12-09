package example;

import java.util.List;
import java.util.Map;
public final class OrderService {
  private final Map<String, List<String>> orders = Map.of("active", List.of("A1", "A2"));
  public List<String> findOrders(String customer) {
    if (!orders.containsKey(customer)) return List.of();
    return orders.get(customer);
  }
}
