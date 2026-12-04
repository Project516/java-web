// A stand-in for the OSGi class Eclipse JDT's JDI loads, so it runs outside an OSGi framework.
package org.eclipse.osgi.service.debug;
public interface DebugOptionsListener { void optionsChanged(DebugOptions options); }
