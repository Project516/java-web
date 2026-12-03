import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintWriter;
import java.net.ConnectException;
import java.net.Socket;

// Sends lines to an EchoServer, waiting for it to listen, and a large write the server echoes back.
public class EchoClient {
  public static void main(String[] args) throws Exception {
    int port = Integer.parseInt(args[0]);
    try (Socket s = connect(port); var in = new BufferedReader(new InputStreamReader(s.getInputStream()));
         var out = new PrintWriter(s.getOutputStream(), true)) {
      System.out.println("connected to " + s.getInetAddress().getHostAddress() + ":" + s.getPort());
      out.println("hello");
      System.out.println(in.readLine());
      // more than the bytes a writer may leave unread, so the writer waits for the reader
      String big = "x".repeat(3 << 20);
      Thread writer = new Thread(() -> out.println(big));
      writer.start();
      System.out.println(in.readLine().length());
      writer.join();
    }
  }

  static Socket connect(int port) throws Exception {
    for (int i = 0; ; i++) {
      try {
        return new Socket("127.0.0.1", port);
      } catch (ConnectException e) {
        if (i == 200) throw e;
        Thread.sleep(50);
      }
    }
  }
}
