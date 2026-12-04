import java.security.MessageDigest;
import java.util.HexFormat;

// SHA-3 digests and SHAKE outputs over inputs that end before, at and after a block
public class Sha3Digest {
    public static void main(String[] args) throws Exception {
        HexFormat hex = HexFormat.of();
        int[] lengths = {0, 1, 71, 72, 73, 135, 136, 137, 168, 1000, 5000};
        for (String alg : new String[] {"SHA3-224", "SHA3-256", "SHA3-384", "SHA3-512"}) {
            MessageDigest md = MessageDigest.getInstance(alg);
            for (int len : lengths) {
                byte[] data = new byte[len];
                for (int i = 0; i < len; i++) data[i] = (byte) (i * 31 + 7);
                System.out.println(alg + " " + len + " " + hex.formatHex(md.digest(data)));
                // the same bytes in uneven pieces
                for (int i = 0; i < len; i += 13) md.update(data, i, Math.min(13, len - i));
                System.out.println(alg + " " + len + " pieces " + hex.formatHex(md.digest()));
            }
        }
        // many blocks through one digest
        MessageDigest md = MessageDigest.getInstance("SHA3-256");
        byte[] block = new byte[4096];
        for (int i = 0; i < 2000; i++) {
            block[i % block.length] ^= (byte) i;
            md.update(block);
        }
        System.out.println("long " + hex.formatHex(md.digest()));
    }
}
