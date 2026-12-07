package example;

import java.util.Map;
public final class InvoiceSerializer {
  public Map<String, Long> serialize(long cents) {
    return Map.of("totalCents", cents);
  }
}
