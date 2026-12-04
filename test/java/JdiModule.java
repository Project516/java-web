import java.lang.module.ModuleDescriptor;
import java.util.TreeSet;

// The Java Debug Interface is in the boot layer and exports its API, as OSGi frameworks
// read the boot layer's exports to give bundles the JDK's packages.
public class JdiModule {
  public static void main(String[] args) throws Exception {
    var jdi = ModuleLayer.boot().findModule("jdk.jdi").orElseThrow();
    var exported = new TreeSet<String>();
    for (ModuleDescriptor.Exports e : jdi.getDescriptor().exports()) if (!e.isQualified()) exported.add(e.source());
    System.out.println(exported);
    var vmm = com.sun.jdi.Bootstrap.virtualMachineManager();
    var connectors = new TreeSet<String>();
    for (var c : vmm.allConnectors()) connectors.add(c.name() + " " + c.transport().name());
    System.out.println(connectors);
  }
}
