import com.sun.jdi.Field;
import com.sun.jdi.ObjectReference;
import com.sun.jdi.ReferenceType;
import com.sun.jdi.VirtualMachine;
import com.sun.jdi.event.ClassPrepareEvent;
import com.sun.jdi.event.Event;
import com.sun.jdi.event.EventSet;
import com.sun.jdi.event.ModificationWatchpointEvent;
import com.sun.jdi.event.VMDeathEvent;
import com.sun.jdi.event.VMDisconnectEvent;
import com.sun.jdi.event.WatchpointEvent;
import com.sun.jdi.request.ClassPrepareRequest;
import com.sun.jdi.request.EventRequest;
import com.sun.jdi.request.ModificationWatchpointRequest;
import com.sun.jdi.request.WatchpointRequest;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

// Data breakpoints as java-debug's Watchpoint sets them: when Points is prepared, reads and writes
// of Points.x, writes of Points.moves from the second on (a hit count), and writes of the long
// Points.far, whose values need more than 32 bits. At the first event in
// an object it also watches writes of x in that object only, from that thread and class.
public class Watch {
  public static void main(String[] args) throws Exception {
    VirtualMachine vm = Jdi.attach(args[0], args[1]);
    System.out.println("can watch " + vm.canWatchFieldAccess() + " " + vm.canWatchFieldModification());
    var erm = vm.eventRequestManager();
    ClassPrepareRequest prepare = erm.createClassPrepareRequest();
    prepare.addClassFilter("Points");
    prepare.enable();
    Map<ObjectReference, String> names = new HashMap<>();
    ModificationWatchpointRequest one = null;
    while (true) {
      EventSet set = vm.eventQueue().remove();
      for (Event e : set) {
        if (e instanceof ClassPrepareEvent cp) {
          ReferenceType type = cp.referenceType();
          Field x = type.fieldByName("x"), moves = type.fieldByName("moves"), far = type.fieldByName("far");
          System.out.println("prepared " + type.name());
          for (WatchpointRequest r : List.of(erm.createAccessWatchpointRequest(x), erm.createModificationWatchpointRequest(x),
              erm.createModificationWatchpointRequest(moves), erm.createModificationWatchpointRequest(far))) {
            r.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
            if (r.field().equals(moves)) r.addCountFilter(2);
            r.enable();
          }
        } else if (e instanceof WatchpointEvent w) {
          ObjectReference o = w.object();
          String in = o == null ? "static" : names.computeIfAbsent(o, k -> "object " + (names.size() + 1));
          String what = w instanceof ModificationWatchpointEvent m
              ? "write " + w.valueCurrent() + " to " + m.valueToBe()
              : "read " + w.valueCurrent();
          String by = w.request().equals(one) ? " (one object)" : "";
          System.out.println(what + " of " + w.field().name() + " in " + in + " at " + Jdi.where(w.location()) + by);
          if (one == null && o != null) {
            one = erm.createModificationWatchpointRequest(w.field());
            one.addThreadFilter(w.thread());
            one.addClassFilter(w.location().declaringType());
            one.addClassFilter("Poin*");
            one.addInstanceFilter(o);
            one.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
            one.enable();
          }
        } else if (e instanceof VMDeathEvent) {
          System.out.println("vm death");
        } else if (e instanceof VMDisconnectEvent) {
          System.out.println("disconnected");
          set.resume();
          return;
        }
      }
      set.resume();
    }
  }
}
