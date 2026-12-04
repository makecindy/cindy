package app.cindy.credentials

import org.json.JSONObject
import java.security.KeyPairGenerator
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/**
 * Test-only JVM controller for Swift's opt-in `AndroidInteropTests`: the production Android
 * descriptor, channel and controller transaction run against Swift's real host session.
 * Fixture passwords are synthetic; private keys never leave either process.
 */
object UnlockInteropPeer {
  @JvmStatic fun main(args: Array<String>) {
    val input = System.`in`.bufferedReader(Charsets.UTF_8)
    fun read(): String = requireNotNull(input.readLine()).also { require(it.length < 65_536) }
    fun write(value: String) { println(value); System.out.flush() }
    val fixture = JSONObject(read())
    val phone = fixture.getString("phone"); val host = fixture.getString("host")
    val membership = fixture.getString("membership"); val realm = fixture.getString("realm")
    val remote = LocalCredentialIdentity.decode(fixture.getString("descriptor"), host, membership, realm)
    val key = KeyPairGenerator.getInstance("EC").run { initialize(ECGenParameterSpec("secp256r1")); generateKeyPair() }
    val publicKey = publicJwk(key.public as ECPublicKey)
    write(LocalCredentialIdentity.encode(phone, membership, realm, publicKey))
    val channel = CredentialChannel(VerifiedIdentity(phone, membership, realm, publicKey), remote, key) {
      System.nanoTime() / 1_000_000
    }
    val controller = ControllerCredentialSession(channel, saveAfterVerification = true)
    write(channel.offer())
    channel.accept(read())
    write(controller.ready())
    val ready = controller.receive(read()) as ControllerCredentialSession.Received.Ready
    check(ready.account.getString("name") == fixture.getString("account"))
    write(controller.authenticate(fixture.getString("wrong").toByteArray(Charsets.UTF_8), remember = true))
    val rejected = controller.receive(read()) as ControllerCredentialSession.Received.Authenticated
    check(!rejected.accepted && rejected.secretToSave == null)
    val password = fixture.getString("password").toByteArray(Charsets.UTF_8)
    write(controller.authenticate(password, remember = true))
    val accepted = controller.receive(read()) as ControllerCredentialSession.Received.Authenticated
    check(accepted.accepted && accepted.secretToSave!!.contentEquals(password))
    val (id, request) = controller.request("{\"op\":\"capabilities\"}")
    write(request)
    val response = controller.receive(read()) as ControllerCredentialSession.Received.Response
    check(response.id == id && response.success)
    write(response.body)
    write(channel.seal(ByteArray(0), "revoke"))
    controller.close()
  }
}
