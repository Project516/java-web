import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintWriter;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;

// Answers each line with it in upper case until the client closes, then once more.
public class EchoServer {
  public static void main(String[] args) throws Exception {
    try (var server = new ServerSocket(Integer.parseInt(args[0]), 50, InetAddress.getLoopbackAddress())) {
      System.out.println("listening");
      for (int i = 0; i < 2; i++) {
        try (Socket s = server.accept();
             var in = new BufferedReader(new InputStreamReader(s.getInputStream()));
             var out = new PrintWriter(s.getOutputStream(), true)) {
          System.out.println("accepted from " + s.getInetAddress().getHostAddress());
          for (String line; (line = in.readLine()) != null; ) out.println(line.toUpperCase());
          System.out.println("client closed");
        }
      }
    }
  }
}
