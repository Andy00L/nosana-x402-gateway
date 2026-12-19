const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

// Bitcoin-alphabet base58 of a byte string, as bs58 6.x encodes it.
export const encodeBase58 = (bytes: Uint8Array): string => {
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let digitIndex = 0; digitIndex < digits.length; digitIndex += 1) {
      carry += (digits[digitIndex] ?? 0) << 8;
      digits[digitIndex] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let leadingZeros = "";
  for (const byte of bytes) {
    if (byte !== 0) {
      break;
    }
    leadingZeros += "1";
  }
  return leadingZeros + digits.reverse().map((digit) => BASE58_ALPHABET[digit]).join("");
};
