import static java.lang.constant.ConstantDescs.*;

import java.lang.classfile.ClassFile;
import java.lang.constant.ClassDesc;
import java.lang.constant.DynamicConstantDesc;
import java.lang.constant.MethodTypeDesc;
import java.lang.invoke.MethodHandle;
import java.lang.invoke.MethodHandles;
import java.lang.invoke.MethodType;

// What compiled code knows of its operands where an instruction runs for the
// first time after it was compiled, and in bytecode javac does not write.
public class OperandFacts {
    static class Node { Node next; Object item; int v; }
    static class Item { int id = 7; }
    static class Items { static Object make() { return new Item(); } }
    static class Lazy { static Node node = null; }

    // Item stays unresolved here while every item is null
    static Item second(Node n) { return (Item) n.next.item; }
    static Item inlined(Node n) { return second(n); }
    static boolean isItem(Node n) { return n.next.item instanceof Item; }
    static boolean inlinedTest(Node n) { return isItem(n); }

    static int nullAfterFirstUse(Node h, boolean use) {
        try {
            int a = h.next.v;
            if (use) return Lazy.node.v;
            return a;
        } catch (NullPointerException e) {
            return -1;
        }
    }

    static Class<?> generated() throws Exception {
        ClassDesc self = ClassDesc.of("Generated");
        MethodTypeDesc test = MethodTypeDesc.of(CD_int, CD_Object);
        byte[] bytes = ClassFile.of().build(self, c -> {
            c.withField("n", CD_int, ClassFile.ACC_PUBLIC);
            for (String rel : new String[] {"lt", "ge", "gt", "le", "eq", "ne"}) {
                c.withMethodBody(rel, test, ClassFile.ACC_PUBLIC | ClassFile.ACC_STATIC, b -> {
                    var yes = b.newLabel();
                    b.aload(0).instanceOf(CD_String);
                    switch (rel) {
                        case "lt" -> b.iflt(yes);
                        case "ge" -> b.ifge(yes);
                        case "gt" -> b.ifgt(yes);
                        case "le" -> b.ifle(yes);
                        case "eq" -> b.ifeq(yes);
                        default -> b.ifne(yes);
                    }
                    b.iconst_0().ireturn().labelBinding(yes).iconst_1().ireturn();
                });
            }
            c.withMethodBody("constant", MethodTypeDesc.of(CD_int), ClassFile.ACC_PUBLIC | ClassFile.ACC_STATIC, b ->
                b.loadConstant(DynamicConstantDesc.ofNamed(BSM_NULL_CONSTANT, "_", self)).getfield(self, "n", CD_int).ireturn());
        });
        return MethodHandles.lookup().defineClass(bytes);
    }

    public static void main(String[] args) throws Throwable {
        Node n = new Node();
        n.next = new Node();
        n.next.v = 3;
        int sum = 0;
        for (int i = 0; i < 3000; i++) {
            if (inlined(n) != null || inlinedTest(n)) throw new AssertionError();
            sum += nullAfterFirstUse(n, false);
        }
        System.out.println(sum);
        n.next.item = Items.make();
        System.out.println(inlined(n).id + " " + inlinedTest(n) + " " + inlined(n).id);
        for (int i = 0; i < 3; i++) System.out.println(nullAfterFirstUse(n, true) + " " + nullAfterFirstUse(n, false));

        Class<?> g = generated();
        for (String rel : new String[] {"lt", "ge", "gt", "le", "eq", "ne"}) {
            MethodHandle h = MethodHandles.lookup().findStatic(g, rel, MethodType.methodType(int.class, Object.class));
            int string = 0, other = 0;
            for (int i = 0; i < 2000; i++) {
                string += (int) h.invokeExact((Object) "s");
                other += (int) h.invokeExact((Object) g);
            }
            System.out.println(rel + " " + string + " " + other);
        }
        MethodHandle constant = MethodHandles.lookup().findStatic(g, "constant", MethodType.methodType(int.class));
        int thrown = 0;
        for (int i = 0; i < 2000; i++) {
            try {
                thrown += (int) constant.invokeExact();
            } catch (NullPointerException e) {
                thrown++;
            }
        }
        System.out.println("constant " + thrown);
    }
}
