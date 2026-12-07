package example;

import java.util.Map;
public final class WebhookEventFormatter {
  public Map<String, String> format(PaymentStatus status) {
    return Map.of("status", status.wireName());
  }
}
