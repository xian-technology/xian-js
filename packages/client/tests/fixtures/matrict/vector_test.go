// Deterministic public fixture. Run with Go 1.27.4: go test vector_test.go
package matrict

import (
	"bytes"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/hpke"
	"crypto/mldsa"
	"crypto/mlkem"
	"crypto/sha3"
	"crypto/sha512"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
	"testing/cryptotest"
)

func TestWalletInterop(t *testing.T) {
	cryptotest.SetGlobalRandom(t, 83721)
	domain := func(s string) []byte { return []byte("XIAN-MATRICT-N50-" + s + "\x00\x01") }
	cat := func(p ...[]byte) []byte { return bytes.Join(p, nil) }
	master := bytes.Repeat([]byte{7}, 32)
	scope := cat([]byte{6}, []byte("vector"), bytes.Repeat([]byte{0xa1}, 32), []byte("con_native_shielded_pool\x00currency\x00"))
	prefix := bytes.Repeat([]byte{3}, 16)
	mac := hmac.New(sha512.New384, master)
	mac.Write(cat(domain("DISCOVERY"), scope, prefix))
	tag := cat(prefix, mac.Sum(nil)[:16])
	derive := func(label string, n int) []byte {
		key, err := hkdf.Key(sha512.New, master, scope, string(cat(domain(label), tag)), n)
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	seed := derive("LATTICE", 32)
	sig, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), derive("MLDSA65", 32))
	if err != nil {
		t.Fatal(err)
	}
	pub := sig.Public().(*mldsa.PublicKey).Bytes()
	serial := sha3.Sum256(cat(domain("SERIAL"), pub))
	key, err := mlkem.NewDecapsulationKey768(derive("MLKEM768", 64))
	if err != nil {
		t.Fatal(err)
	}
	hp, err := hpke.NewMLKEMPublicKey(key.EncapsulationKey())
	if err != nil {
		t.Fatal(err)
	}
	pk, coin := bytes.Repeat([]byte{0x31}, 3584), bytes.Repeat([]byte{0x25}, 4480)
	digest := sha3.Sum384(cat(pk, coin))
	info := cat(domain("DELIVERY"), scope, tag, []byte{1}, digest[:])
	plain := cat(bytes.Repeat([]byte{0x03}, 461), []byte{32, 0, 0, 0, 0, 0, 0, 0})
	cipher, err := hpke.Seal(hp, hpke.HKDFSHA256(), hpke.AES256GCM(), info, plain)
	if err != nil {
		t.Fatal(err)
	}
	result := map[string]string{}
	for k, v := range map[string][]byte{"scope": scope, "tag": tag, "serial": serial[:], "lattice_seed": seed, "packet": cat(tag, cipher)} {
		result[k] = hex.EncodeToString(v)
	}
	file, err := json.MarshalIndent(result, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	file = append(file, '\n')
	if os.Getenv("XIAN_REGENERATE_MATRICT_VECTOR") == "1" {
		if err := os.WriteFile("vector.json", file, 0644); err != nil {
			t.Fatal(err)
		}
	}
	golden, err := os.ReadFile("vector.json")
	if err != nil || !bytes.Equal(file, golden) {
		t.Fatal("wallet fixture mismatch", err)
	}
}

// A wallet scenario may export ONLY these public signed records and resolved rings.
func TestPublishedSpendAuthority(t *testing.T) {
	dir := os.Getenv("XIAN_MATRICT_PUBLIC_VECTOR")
	if dir == "" {
		t.Skip("set XIAN_MATRICT_PUBLIC_VECTOR to the JS scenario's exported public directory")
	}
	load := func(name string) []byte {
		b, err := os.ReadFile(dir + "/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	var network struct {
		ChainID string `json:"chain_id"`
		PoolID  string `json:"pool_id"`
	}
	if err := json.Unmarshal(load("scope.json"), &network); err != nil {
		t.Fatal(err)
	}
	id, err := hex.DecodeString(network.PoolID)
	if err != nil {
		t.Fatal(err)
	}
	scope := bytes.Join([][]byte{{byte(len(network.ChainID))}, []byte(network.ChainID), id, []byte("con_native_shielded_pool\x00currency\x00")}, nil)
	for name, ring := range map[string]string{"pay.bin": "ring.bin", "withdraw.bin": "withdraw-ring.bin"} {
		wire := load(name)
		digest := sha3.Sum384(load(ring))
		if !bytes.Equal(digest[:], wire[5:53]) {
			t.Fatal("resolved ledger digest mismatch")
		}
		body := wire[:len(wire)-2*(1952+3309)]
		for slot := 0; slot < 2; slot++ {
			start := len(body) + slot*(1952+3309)
			pk, sig := wire[start:start+1952], wire[start+1952:start+1952+3309]
			key, err := mldsa.NewPublicKey(mldsa.MLDSA65(), pk)
			if err != nil {
				t.Fatal(err)
			}
			serial := sha3.Sum256(append([]byte("XIAN-MATRICT-N50-SERIAL\x00\x01"), pk...))
			if !bytes.Equal(serial[:], wire[453+slot*32:485+slot*32]) {
				t.Fatal("incorrect serial binding")
			}
			prefix := bytes.Join([][]byte{[]byte("XIAN-MATRICT-N50-SPEND\x00\x01"), scope, {byte(slot)}}, nil)
			signed := sha3.Sum384(append(prefix, body...))
			if err := mldsa.Verify(key, signed[:], sig, nil); err != nil {
				t.Fatal("incorrect spend authority", err)
			}
			tampered := bytes.Clone(body)
			tampered[9000] ^= 1
			wrong := sha3.Sum384(append(prefix, tampered...))
			if mldsa.Verify(key, wrong[:], sig, nil) == nil {
				t.Fatal("accepted changed delivery")
			}
		}
	}
}
