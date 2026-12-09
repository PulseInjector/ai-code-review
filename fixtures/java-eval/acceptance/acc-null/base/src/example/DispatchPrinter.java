package example;

public final class DispatchPrinter {
  public String print(String code) {
    Manifest manifest = new CarrierLookup().findManifest(code);
    return manifest.code() + ":" + manifest.weightGrams() + "g";
  }
}
