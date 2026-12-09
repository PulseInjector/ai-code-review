package example;

public final class PartnerSink {
  public boolean accepts(PaymentStatus status) {
    String wireStatus = new WebhookEventFormatter().format(status).get("status");
    return "settled".equals(wireStatus);
  }
}
