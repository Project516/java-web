// java.util.Random.next: the Java method's compareAndSet loop on the seed,
// without the loop, as Java threads share one JS thread. It updates the same
// AtomicLong, so sharing, serialization and reflection see the seed.

import type { JObject } from "../runtime.ts";
import type { Natives } from "./util.ts";
import { nonNull } from "./util.ts";

export const intrinsics: Natives = {
  "java/util/Random.next(I)I": (t, [random, bits]) => {
    const seed = nonNull<JObject>(t.vm.getField(random, "java/util/Random", "seed"));
    const value: bigint = t.vm.getField(seed, "java/util/concurrent/atomic/AtomicLong", "value");
    const next = BigInt.asUintN(48, value * 0x5DEECE66Dn + 0xBn);
    t.vm.setField(seed, "java/util/concurrent/atomic/AtomicLong", "value", next);
    // a long shift count is taken mod 64
    return Number(BigInt.asIntN(32, next >> BigInt((48 - bits) & 63)));
  },
};
