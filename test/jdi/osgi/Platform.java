// A stand-in for the OSGi class Eclipse JDT's JDI loads, so it runs outside an OSGi framework.
package org.eclipse.core.runtime;
import org.eclipse.core.runtime.preferences.IPreferencesService;
public final class Platform {
  public static IExtensionRegistry getExtensionRegistry() { return null; }
  public static IPreferencesService getPreferencesService() { return null; }
}
