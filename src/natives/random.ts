// java.util.Random.next: the Java method's compareAndSet loop on the seed,
// without the loop, as Java threads share one JS thread. It updates the same
// AtomicLong, so sharing, serialization and reflection see the seed.

import type { FieldKey, JObject } from "../runtime.ts";
import type { JVM } from "../jvm.ts";
import type { Natives } from "./util.ts";
import { nonNull } from "./util.ts";

let keysVm: JVM | null = null;
let seedKey: FieldKey = "f0", valueKey: FieldKey = "f0";

export const intrinsics: Natives = {
  "java/util/Random.next(I)I": (t, [random, bits]) => {
    if (keysVm !== t.vm) {
      seedKey = t.vm.keyOf("java/util/Random", "seed");
      valueKey = t.vm.keyOf("java/util/concurrent/atomic/AtomicLong", "value");
      keysVm = t.vm;
    }
    const seed = nonNull<JObject>(random[seedKey]);
    const next = BigInt.asUintN(48, (seed[valueKey] as bigint) * 0x5DEECE66Dn + 0xBn);
    seed[valueKey] = next;
    // a long shift count is taken mod 64
    return Number(BigInt.asIntN(32, next >> BigInt((48 - bits) & 63)));
  },
};
