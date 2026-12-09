package example;

import java.util.Map;
public final class CarrierLookup {
  private final Map<String, Manifest> manifests = Map.of("BX", new Manifest("BX", 250));
  public Manifest findManifest(String code) {
    return manifests.getOrDefault(code, Manifest.EMPTY);
  }
}
