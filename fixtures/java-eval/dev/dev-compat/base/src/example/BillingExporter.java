package example;

public final class BillingExporter {
  public long exportCents(long cents) {
    return new InvoiceSerializer().serialize(cents).get("totalCents").longValue();
  }
}
