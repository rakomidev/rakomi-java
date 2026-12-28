# Verify rakomi-java releases

A release of rakomi-java is a tag `vX.Y.Z` on this repository and three artifacts on Maven Central, all at
version `X.Y.Z`:

- `com.rakomi:rakomi-jvm`
- `com.rakomi:rakomi-android`
- `com.rakomi:rakomi-android-compose`

Every file Maven Central serves for these artifacts (the JAR or AAR, the POM, the Gradle module metadata, the
sources and javadoc JARs) has a detached OpenPGP signature next to it (`<file>.asc`) and published checksums.

## The release signing key

| | |
|---|---|
| Key | Rakomi release signing (OpenPGP) |
| Fingerprint | `<filled in when the key is published: 40 hexadecimal characters>` |

Fetch the key from either keyserver and compare its fingerprint with the one above before you trust it:

```sh
gpg --keyserver hkps://keys.openpgp.org --recv-keys <FINGERPRINT>
# or
gpg --keyserver hkps://keyserver.ubuntu.com --recv-keys <FINGERPRINT>

gpg --fingerprint <FINGERPRINT>
```

## Verify an artifact

```sh
VERSION=X.Y.Z
BASE=https://repo1.maven.org/maven2/com/rakomi/rakomi-jvm/$VERSION
curl -fsSLO "$BASE/rakomi-jvm-$VERSION.jar"
curl -fsSLO "$BASE/rakomi-jvm-$VERSION.jar.asc"
curl -fsSLO "$BASE/rakomi-jvm-$VERSION.jar.sha1"

gpg --verify "rakomi-jvm-$VERSION.jar.asc" "rakomi-jvm-$VERSION.jar"
echo "$(cat "rakomi-jvm-$VERSION.jar.sha1")  rakomi-jvm-$VERSION.jar" | sha1sum -c -
```

`gpg --verify` must report a good signature, and the key fingerprint it prints must be the one in the table above.
For `rakomi-android` and `rakomi-android-compose` use the same commands with that name and `.aar` in place of
`rakomi-jvm` and `.jar`.

## What this proves, and what it does not

A good signature by the key above proves that the file is the one the release process of this repository
produced and signed. It says nothing about the quality of the code. A release tag is created only for the head
of a merged pull request, and the publish workflow refuses a tag that is not.

## If the key is lost or exposed

The key holder publishes a revocation certificate to both keyservers (`keys.openpgp.org` and
`keyserver.ubuntu.com`) and adds a dated revocation note to this file at once. After that date, do not trust new
signatures by the old key; this file then names the replacement key and its fingerprint.

## Report a vulnerability

See `SECURITY.md`.
