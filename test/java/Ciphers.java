import java.nio.ByteBuffer;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.spec.AlgorithmParameterSpec;
import java.security.spec.NamedParameterSpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Random;
import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.ChaCha20ParameterSpec;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;

// Block cipher modes, ChaCha20-Poly1305, digests over many blocks, Base64,
// elliptic-curve and lattice keys, over many lengths, offsets and buffers. Each line hashes
// all the results of its cases.
public class Ciphers {
  static final HexFormat HEX = HexFormat.of();
  static final byte[] DATA = new byte[1 << 17];
  static MessageDigest out;

  public static void main(String[] args) throws Exception {
    new Random(1).nextBytes(DATA);
    aes();
    otherBlockCiphers();
    gcm();
    chaCha();
    digests();
    base64();
    curves();
    latticeKeys();
  }

  // ML-KEM and ML-DSA hash two SHAKE states at a time
  static void latticeKeys() throws Exception {
    begin();
    for (String alg : new String[] {"SHAKE128-256", "SHAKE256-512"}) {
      MessageDigest md = MessageDigest.getInstance(alg);
      for (int len : new int[] {0, 1, 135, 136, 167, 168, 1000}) {
        md.update(DATA, 0, len);
        add(md.digest());
      }
    }
    end("SHAKE");
    for (String alg : new String[] {"ML-KEM-768", "ML-DSA-65"}) {
      begin();
      KeyPairGenerator g = KeyPairGenerator.getInstance(alg);
      g.initialize(new NamedParameterSpec(alg), seeded(5));
      for (int i = 0; i < 2; i++) {
        KeyPair k = g.generateKeyPair();
        add(k.getPublic().getEncoded());
        add(k.getPrivate().getEncoded());
      }
      end(alg);
    }
  }

  static void begin() throws Exception {
    out = MessageDigest.getInstance("SHA-256");
  }

  static void add(byte[] b) {
    out.update((byte) b.length);
    out.update(b);
  }

  static void add(String s) {
    add(s.getBytes());
  }

  static void end(String name) {
    System.out.println(name + " " + HEX.formatHex(out.digest(), 0, 12));
  }

  static final int[] LENGTHS = {0, 1, 7, 15, 16, 17, 31, 32, 33, 48, 63, 64, 65, 127, 128, 129, 255, 256, 1000, 4096};

  // a new cipher each time: ChaCha20 refuses to encrypt twice with one nonce
  static Cipher init(String name, int mode, SecretKeySpec key, AlgorithmParameterSpec params) throws Exception {
    Cipher c = Cipher.getInstance(name);
    c.init(mode, key, params);
    return c;
  }

  // every way to pass data through a cipher
  static void run(String name, int mode, SecretKeySpec key, AlgorithmParameterSpec params, int len, int unit) throws Exception {
    int n = len - len % unit;
    Cipher c = init(name, mode, key, params);
    byte[] whole = c.doFinal(DATA, 3, n);
    add(whole);
    if (c.getIV() != null) add(c.getIV());

    // in pieces, at offsets into the output
    c = init(name, mode, key, params);
    byte[] pieces = new byte[n + 128];
    int in = 0, at = 5;
    for (int step = 1; in < n; step = step * 3 + 1) {
      int take = Math.min(step, n - in);
      at += c.update(DATA, 3 + in, take, pieces, at);
      in += take;
    }
    at += c.doFinal(pieces, at);
    add(Arrays.copyOf(pieces, at));

    // in place, and overlapping ahead of and behind the input
    for (int shift : new int[] {0, 1, 7, 16, 21, -3, -16}) {
      byte[] buf = Arrays.copyOf(DATA, n + 160);
      c = init(name, mode, key, params);
      int wrote = c.doFinal(buf, 24, n, buf, 24 + shift);
      add(Arrays.copyOfRange(buf, 0, 24 + shift + wrote + 8));
    }

    // heap, direct and read-only buffers
    for (int kind = 0; kind < 3; kind++) {
      ByteBuffer src = kind == 1 ? ByteBuffer.allocateDirect(n + 9) : ByteBuffer.allocate(n + 9);
      src.position(9);
      src.put(DATA, 3, n).position(9);
      if (kind == 2) src = src.asReadOnlyBuffer();
      ByteBuffer dst = kind == 1 ? ByteBuffer.allocateDirect(n + 80) : ByteBuffer.allocate(n + 80);
      dst.position(2);
      c = init(name, mode, key, params);
      c.doFinal(src, dst);
      byte[] got = new byte[dst.position() - 2];
      dst.get(2, got);
      add(got);
      add("" + src.position());
    }
  }

  static void aes() throws Exception {
    for (int keyLen : new int[] {16, 24, 32}) {
      SecretKeySpec key = new SecretKeySpec(DATA, keyLen, keyLen, "AES");
      IvParameterSpec iv = new IvParameterSpec(DATA, 100, 16);
      // a counter that carries through every byte
      byte[] high = new byte[16];
      Arrays.fill(high, (byte) 0xff);
      high[15] = (byte) 0xfe;
      for (String name : new String[] {"ECB/NoPadding", "ECB/PKCS5Padding", "CBC/NoPadding", "CBC/PKCS5Padding", "CTR/NoPadding"}) {
        begin();
        String full = "AES/" + name;
        Cipher c = Cipher.getInstance(full);
        boolean ecb = name.startsWith("ECB"), stream = name.startsWith("CTR"), padded = name.endsWith("PKCS5Padding");
        int unit = stream || padded ? 1 : 16;
        for (int len : LENGTHS) {
          run(full, Cipher.ENCRYPT_MODE, key, ecb ? null : iv, len, unit);
          if (!padded) run(full, Cipher.DECRYPT_MODE, key, ecb ? null : iv, len, unit);
          else {
            c.init(Cipher.ENCRYPT_MODE, key, ecb ? null : iv);
            byte[] enc = c.doFinal(DATA, 0, len);
            c.init(Cipher.DECRYPT_MODE, key, ecb ? null : iv);
            add(c.doFinal(enc));
          }
        }
        // past the size the modes split their input at
        c.init(Cipher.ENCRYPT_MODE, key, ecb ? null : iv);
        byte[] big = c.doFinal(DATA, 1, 112000);
        add(big);
        c.init(Cipher.DECRYPT_MODE, key, ecb ? null : iv);
        add(c.doFinal(big));
        if (stream) run(full, Cipher.ENCRYPT_MODE, key, new IvParameterSpec(high), 100, 1);
        end("AES/" + name + " " + keyLen);
      }
    }
  }

  // ciphers that share the mode classes with AES
  static void otherBlockCiphers() throws Exception {
    String[][] ciphers = {{"DES", "8"}, {"DESede", "24"}, {"Blowfish", "16"}};
    for (String[] cipher : ciphers) {
      SecretKeySpec key = new SecretKeySpec(DATA, 40, Integer.parseInt(cipher[1]), cipher[0]);
      IvParameterSpec iv = new IvParameterSpec(DATA, 100, 8);
      begin();
      for (String name : new String[] {"ECB/NoPadding", "CBC/PKCS5Padding", "CTR/NoPadding"}) {
        String full = cipher[0] + "/" + name;
        boolean ecb = name.startsWith("ECB");
        for (int len : new int[] {0, 8, 40, 129}) {
          run(full, Cipher.ENCRYPT_MODE, key, ecb ? null : iv, len, ecb ? 8 : 1);
          if (!name.endsWith("PKCS5Padding")) run(full, Cipher.DECRYPT_MODE, key, ecb ? null : iv, len, ecb ? 8 : 1);
        }
      }
      end(cipher[0]);
    }
  }

  static void gcm() throws Exception {
    Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
    int ivs = 0;
    for (int keyLen : new int[] {16, 24, 32}) {
      SecretKeySpec key = new SecretKeySpec(DATA, 2 * keyLen, keyLen, "AES");
      begin();
      for (int len : LENGTHS) {
        // 96-bit IVs and others, which are hashed; every tag length
        byte[] iv = Arrays.copyOfRange(DATA, 200 + ivs, 200 + ivs + (ivs % 3 == 0 ? 7 + ivs % 40 : 12));
        GCMParameterSpec params = new GCMParameterSpec(96 + 8 * (ivs % 5), iv);
        ivs++;
        c.init(Cipher.ENCRYPT_MODE, key, params);
        c.updateAAD(DATA, 9, len % 50);
        byte[] enc = c.doFinal(DATA, 1, len);
        add(enc);
        c.init(Cipher.DECRYPT_MODE, key, params);
        c.updateAAD(DATA, 9, len % 50);
        add(c.doFinal(enc));
        // in place, then with a tag that does not match
        byte[] buf = Arrays.copyOf(enc, enc.length + 40);
        c.init(Cipher.DECRYPT_MODE, key, params);
        c.updateAAD(DATA, 9, len % 50);
        add("" + c.doFinal(buf, 0, enc.length, buf, 3));
        add(Arrays.copyOf(buf, len + 3));
        enc[enc.length - 1] ^= 1;
        try {
          c.init(Cipher.DECRYPT_MODE, key, params);
          c.doFinal(enc);
          add("accepted");
        } catch (Exception e) {
          add(e.toString());
        }
      }
      // the buffer forms, each with its own IV
      for (int len : new int[] {0, 17, 1000, 5000, 70000}) {
        for (int kind = 0; kind < 2; kind++) {
          ByteBuffer src = kind == 0 ? ByteBuffer.allocateDirect(len) : ByteBuffer.allocate(len);
          src.put(DATA, 0, len).flip();
          ByteBuffer dst = kind == 0 ? ByteBuffer.allocateDirect(len + 16) : ByteBuffer.allocate(len + 16);
          GCMParameterSpec params = new GCMParameterSpec(128, DATA, 1000 + ivs++, 12);
          c.init(Cipher.ENCRYPT_MODE, key, params);
          c.updateAAD(ByteBuffer.wrap(DATA, 0, 33));
          c.update(src, dst);
          c.doFinal(src, dst);
          byte[] enc = new byte[dst.position()];
          dst.get(0, enc);
          add(enc);
          ByteBuffer back = kind == 0 ? ByteBuffer.allocateDirect(len + 16) : ByteBuffer.allocate(len + 16);
          c.init(Cipher.DECRYPT_MODE, key, params);
          c.updateAAD(ByteBuffer.wrap(DATA, 0, 33));
          c.doFinal(dst.flip(), back);
          byte[] plain = new byte[back.position()];
          back.get(0, plain);
          add(plain);
        }
      }
      end("GCM " + keyLen);
    }
  }

  static void chaCha() throws Exception {
    SecretKeySpec key = new SecretKeySpec(DATA, 500, 32, "ChaCha20");
    begin();
    for (int len : LENGTHS) {
      run("ChaCha20", Cipher.ENCRYPT_MODE, key, new ChaCha20ParameterSpec(Arrays.copyOfRange(DATA, 600, 612), len), len, 1);
    }
    // the 32-bit counter word wraps
    run("ChaCha20", Cipher.ENCRYPT_MODE, key, new ChaCha20ParameterSpec(Arrays.copyOfRange(DATA, 600, 612), -3), 1000, 1);
    end("ChaCha20");

    begin();
    Cipher c = Cipher.getInstance("ChaCha20-Poly1305");
    int ivs = 0;
    for (int len : LENGTHS) {
      IvParameterSpec iv = new IvParameterSpec(DATA, 700 + ivs++, 12);
      c.init(Cipher.ENCRYPT_MODE, key, iv);
      c.updateAAD(DATA, 9, len % 70);
      byte[] enc = c.doFinal(DATA, 1, len);
      add(enc);
      c.init(Cipher.DECRYPT_MODE, key, iv);
      c.updateAAD(DATA, 9, len % 70);
      add(c.doFinal(enc));
      for (int kind = 0; kind < 2; kind++) {
        ByteBuffer src = kind == 0 ? ByteBuffer.allocateDirect(len) : ByteBuffer.allocate(len);
        src.put(DATA, 0, len).flip();
        ByteBuffer dst = ByteBuffer.allocateDirect(len + 16);
        c.init(Cipher.ENCRYPT_MODE, key, new IvParameterSpec(DATA, 800 + ivs++, 12));
        c.doFinal(src, dst);
        byte[] got = new byte[dst.position()];
        dst.get(0, got);
        add(got);
      }
    }
    // a tag over bytes that are all ones keeps the accumulator large
    byte[] ones = new byte[5000];
    Arrays.fill(ones, (byte) 0xff);
    c.init(Cipher.ENCRYPT_MODE, key, new IvParameterSpec(DATA, 900, 12));
    c.updateAAD(ones);
    add(c.doFinal(ones));
    end("ChaCha20-Poly1305");
  }

  static void digests() throws Exception {
    for (String alg : new String[] {"MD2", "MD5", "SHA-1", "SHA-224", "SHA-256", "SHA-384", "SHA-512", "SHA-512/224",
        "SHA3-224", "SHA3-256", "SHA3-384", "SHA3-512"}) {
      begin();
      MessageDigest md = MessageDigest.getInstance(alg);
      for (int len = 0; len < 700; len += 1 + len / 16) {
        md.update(DATA, len % 9, len);
        add(md.digest());
      }
      // whole blocks after a partial one
      md.update(DATA, 0, 3);
      md.update(DATA, 3, 20000);
      md.update(DATA, 20003, 1);
      add(md.digest());
      ByteBuffer direct = ByteBuffer.allocateDirect(9000);
      direct.put(DATA, 0, 9000).flip();
      md.update(direct);
      add(md.digest());
      end(alg);
    }
    begin();
    for (String alg : new String[] {"HmacSHA1", "HmacSHA256", "HmacSHA512"}) {
      Mac mac = Mac.getInstance(alg);
      for (int keyLen : new int[] {1, 64, 200}) {
        mac.init(new SecretKeySpec(DATA, 0, keyLen, alg));
        mac.update(DATA, 5, 10000);
        add(mac.doFinal());
        add(mac.doFinal(new byte[0]));
      }
    }
    for (String alg : new String[] {"PBKDF2WithHmacSHA1", "PBKDF2WithHmacSHA256", "PBKDF2WithHmacSHA512"}) {
      PBEKeySpec spec = new PBEKeySpec("password".toCharArray(), Arrays.copyOf(DATA, 16), 300, 640);
      add(SecretKeyFactory.getInstance(alg).generateSecret(spec).getEncoded());
    }
    end("hmac pbkdf2");
  }

  static void base64() throws Exception {
    Base64.Encoder[] encoders = {Base64.getEncoder(), Base64.getUrlEncoder(), Base64.getMimeEncoder(),
        Base64.getEncoder().withoutPadding(), Base64.getMimeEncoder(20, new byte[] {'\n'})};
    Base64.Decoder[] decoders = {Base64.getDecoder(), Base64.getUrlDecoder(), Base64.getMimeDecoder(),
        Base64.getDecoder(), Base64.getMimeDecoder()};
    begin();
    for (int e = 0; e < encoders.length; e++) {
      for (int len = 0; len < 600; len += 1 + len / 32) {
        byte[] enc = encoders[e].encode(Arrays.copyOfRange(DATA, len, 2 * len));
        add(enc);
        add(decoders[e].decode(enc));
      }
      add(decoders[e].decode(encoders[e].encode(DATA)));
      ByteBuffer direct = ByteBuffer.allocateDirect(999);
      direct.put(DATA, 0, 999).flip();
      ByteBuffer encoded = encoders[e].encode(direct);
      add(decoders[e].decode(encoded).remaining() + "");
    }
    // bytes outside the alphabet, at every place in a group
    byte[] good = Base64.getEncoder().encode(Arrays.copyOf(DATA, 90));
    for (int at = 0; at < 24; at++) {
      for (byte bad : new byte[] {'=', '-', '_', '+', '/', '\n', ' ', 0, (byte) 0x80, (byte) 0xff}) {
        byte[] b = good.clone();
        b[40 + at % 8] = bad;
        if (at >= 8) b[at] = bad;
        for (int d = 0; d < 3; d++) {
          try {
            add(decoders[d].decode(b));
          } catch (IllegalArgumentException x) {
            add(x.getMessage());
          }
        }
      }
    }
    byte[] small = new byte[10];
    try {
      Base64.getDecoder().decode(good, small);
    } catch (IllegalArgumentException x) {
      add(x.getMessage());
    }
    add(small);
    end("Base64");
  }

  static SecureRandom seeded(int seed) throws Exception {
    SecureRandom r = SecureRandom.getInstance("SHA1PRNG");
    r.setSeed(seed);
    return r;
  }

  static void curves() throws Exception {
    for (String curve : new String[] {"X25519", "X448"}) {
      begin();
      KeyPairGenerator g = KeyPairGenerator.getInstance(curve);
      g.initialize(new NamedParameterSpec(curve), seeded(3));
      KeyPair a = g.generateKeyPair();
      for (int i = 0; i < 3; i++) {
        KeyPair b = g.generateKeyPair();
        KeyAgreement ka = KeyAgreement.getInstance(curve);
        ka.init(a.getPrivate());
        ka.doPhase(b.getPublic(), true);
        add(ka.generateSecret());
        add(b.getPublic().getEncoded());
      }
      end(curve);
    }
    for (String curve : new String[] {"Ed25519", "Ed448"}) {
      begin();
      KeyPairGenerator g = KeyPairGenerator.getInstance(curve);
      g.initialize(new NamedParameterSpec(curve), seeded(4));
      for (int i = 0; i < 2; i++) {
        KeyPair k = g.generateKeyPair();
        add(k.getPublic().getEncoded());
        Signature s = Signature.getInstance(curve);
        s.initSign(k.getPrivate());
        s.update(DATA, i, 100 * i);
        byte[] sig = s.sign();
        add(sig);
        s.initVerify(k.getPublic());
        s.update(DATA, i, 100 * i);
        add("" + s.verify(sig));
        sig[2] ^= 4;
        s.initVerify(k.getPublic());
        s.update(DATA, i, 100 * i);
        try {
          add("" + s.verify(sig));
        } catch (Exception e) {
          add(e.toString());
        }
      }
      end(curve);
    }
    for (int bits : new int[] {256, 384, 521}) {
      begin();
      SecureRandom rnd = seeded(bits);
      KeyPairGenerator g = KeyPairGenerator.getInstance("EC");
      g.initialize(bits, rnd);
      KeyPair a = g.generateKeyPair();
      for (int i = 0; i < 2; i++) {
        KeyPair b = g.generateKeyPair();
        add(b.getPublic().getEncoded());
        add(b.getPrivate().getEncoded());
        KeyAgreement ka = KeyAgreement.getInstance("ECDH");
        ka.init(a.getPrivate());
        ka.doPhase(b.getPublic(), true);
        add(ka.generateSecret());
        for (String alg : new String[] {"SHA256withECDSA", "SHA512withECDSAinP1363Format"}) {
          Signature s = Signature.getInstance(alg);
          s.initSign(b.getPrivate(), rnd);
          s.update(DATA, i, 50);
          byte[] sig = s.sign();
          add(sig);
          s.initVerify(b.getPublic());
          s.update(DATA, i, 50);
          add("" + s.verify(sig));
          s.initVerify(a.getPublic());
          s.update(DATA, i, 50);
          add("" + s.verify(sig));
        }
      }
      end("EC " + bits);
    }
  }
}
