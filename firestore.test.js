const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE = "alice_uid_001";
const BOB = "bob_uid_002";
const MALLORY = "mallory_uid_003";

const [host, portStr] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085").split(":");
const port = parseInt(portStr, 10);

let testEnv;

const pastTime = (offsetMs = 5000) => new Date(Date.now() - offsetMs);
const futureTime = (offsetMs = 60000) => new Date(Date.now() + offsetMs);

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules, host, port },
  });
});

after(async () => {
  if (testEnv) await testEnv.cleanup();
});

beforeEach(async () => {
  if (testEnv) await testEnv.clearFirestore();
});

async function seedGroupWithInvite(groupId = "grp_wknd1", code = "WKND-8492") {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const ts = pastTime(10000);
    await db.collection("groups").doc(groupId).set({
      ownerId: ALICE,
      name: "Weekend Crew",
      description: "Road trip memories",
      inviteCode: code,
      coverUrl: "res:img_weekend_crew_1798563763143",
      allowExports: true,
      memberUids: [ALICE],
      adminUids: [ALICE],
      photoCount: 0,
      keyEpoch: 1,
      createdAt: ts,
      updatedAt: ts,
    });
    await db.collection("invitations").doc(code).set({
      code,
      groupId,
      groupName: "Weekend Crew",
      createdBy: ALICE,
      active: true,
      createdAt: ts,
      updatedAt: ts,
    });
    await db.collection("groupMembers").doc(`${groupId}_${ALICE}`).set({
      groupId,
      userId: ALICE,
      displayName: "Alice",
      username: "alice",
      role: "OWNER",
      avatarUrl: "res:img_profile_avatar_1798563762594",
      memberUids: [ALICE],
      joinedAt: ts,
      updatedAt: ts,
    });
  });
}

// --- 1. Unauthenticated denial ---
test("Unauthenticated requests are denied across collections", async () => {
  await seedGroupWithInvite();
  const db = testEnv.unauthenticatedContext().firestore();
  await assertFails(db.collection("users").doc(ALICE).get());
  await assertFails(db.collection("groups").doc("grp_wknd1").get());
  await assertFails(db.collection("groups").where("memberUids", "array-contains", ALICE).get());
  await assertFails(db.collection("invitations").doc("WKND-8492").get());
  await assertFails(db.collection("photos").where("memberUids", "array-contains", ALICE).get());
  await assertFails(db.collection("albums").where("userId", "==", ALICE).get());
  await assertFails(db.collection("notifications").where("recipientId", "==", ALICE).get());
});

// --- 2. Users (owner PII isolation) ---
test("User profile: owner CRUD succeeds, cross-user denied, @DocumentId id rejected", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE).firestore();
  const bobDb = testEnv.authenticatedContext(BOB).firestore();
  const ts = pastTime(5000);

  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE).set({
      userId: ALICE,
      displayName: "Alice Morgan",
      username: "alicemorgan",
      email: "alice@example.com",
      bio: "Film lover",
      avatarUrl: "https://example.com/alice.jpg",
      twoFactorEnabled: false,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Cross-user get/update denied
  await assertFails(bobDb.collection("users").doc(ALICE).get());
  await assertFails(bobDb.collection("users").doc(ALICE).update({ displayName: "Hacked", updatedAt: pastTime(500) }));

  // Owner partial update succeeds
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE).update({
      displayName: "Alice M.",
      bio: "35mm shots",
      updatedAt: pastTime(1000),
    })
  );

  // Future timestamp rejected
  await assertFails(
    aliceDb.collection("users").doc(ALICE).update({
      displayName: "Future",
      updatedAt: futureTime(),
    })
  );

  // Immutable createdAt mutation rejected
  await assertFails(
    aliceDb.collection("users").doc(ALICE).update({
      createdAt: pastTime(1000),
      updatedAt: pastTime(500),
    })
  );

  // Extra `id` key rejected
  await assertFails(
    bobDb.collection("users").doc(BOB).set({
      id: BOB,
      userId: BOB,
      displayName: "Bob",
      username: "bob",
      createdAt: ts,
      updatedAt: ts,
    })
  );
});

// --- 3. Groups & Invite-Verified Multi-User Join Flow ---
test("User A creates group + invite + member in atomic batch; User B joins with invite; Mallory blocked", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE).firestore();
  const bobDb = testEnv.authenticatedContext(BOB).firestore();
  const malloryDb = testEnv.authenticatedContext(MALLORY).firestore();
  const ts = pastTime(8000);

  const batch = aliceDb.batch();
  batch.set(aliceDb.collection("groups").doc("grp_trip"), {
    ownerId: ALICE,
    name: "Tokyo Trip",
    description: "Shibuya nights",
    inviteCode: "TOKY-2026",
    coverUrl: "res:img_weekend_crew_1798563763143",
    allowExports: true,
    memberUids: [ALICE],
    adminUids: [ALICE],
    photoCount: 0,
    keyEpoch: 1,
    createdAt: ts,
    updatedAt: ts,
  });
  batch.set(aliceDb.collection("invitations").doc("TOKY-2026"), {
    code: "TOKY-2026",
    groupId: "grp_trip",
    groupName: "Tokyo Trip",
    createdBy: ALICE,
    active: true,
    createdAt: ts,
    updatedAt: ts,
  });
  batch.set(aliceDb.collection("groupMembers").doc(`grp_trip_${ALICE}`), {
    groupId: "grp_trip",
    userId: ALICE,
    displayName: "Alice",
    username: "alice",
    role: "OWNER",
    avatarUrl: "res:img_profile_avatar_1798563762594",
    memberUids: [ALICE],
    joinedAt: ts,
    updatedAt: ts,
  });
  await assertSucceeds(batch.commit());

  // Unfiltered list on groups & invitations must fail
  await assertFails(bobDb.collection("groups").get());
  await assertFails(bobDb.collection("invitations").get());

  // Mallory cannot read private group or force-join without valid invite code
  await assertFails(malloryDb.collection("groups").doc("grp_trip").get());
  await assertFails(
    malloryDb.collection("groups").doc("grp_trip").update({
      memberUids: [ALICE, MALLORY],
      lastInviteCode: "FAKE-0000",
      updatedAt: pastTime(500),
    })
  );

  // Bob looks up exact invite code & joins validly
  await assertSucceeds(bobDb.collection("invitations").doc("TOKY-2026").get());
  await assertSucceeds(
    bobDb.collection("groups").doc("grp_trip").update({
      memberUids: [ALICE, BOB],
      lastInviteCode: "TOKY-2026",
      updatedAt: pastTime(500),
    })
  );
  await assertSucceeds(
    bobDb.collection("groupMembers").doc(`grp_trip_${BOB}`).set({
      groupId: "grp_trip",
      userId: BOB,
      displayName: "Bob",
      username: "bob",
      role: "MEMBER",
      avatarUrl: "res:img_profile_avatar_1798563762594",
      memberUids: [ALICE, BOB],
      joinedAt: pastTime(400),
      updatedAt: pastTime(400),
    })
  );

  // Bob's filtered query matches CircleFirestoreRepository.observeGroups
  await assertSucceeds(bobDb.collection("groups").where("memberUids", "array-contains", BOB).get());
  await assertSucceeds(
    bobDb.collection("groupMembers").where("memberUids", "array-contains", BOB).where("groupId", "==", "grp_trip").get()
  );
});

// --- 4. Photos, Reactions & Comments (real-time sharing + Base64 block) ---
test("Photos, reactions, comments: member access works, non-member & Base64 data URIs blocked", async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const ts = pastTime(10000);
    await db.collection("groups").doc("grp_shared").set({
      ownerId: ALICE,
      name: "Best Friends",
      description: "Daily snaps",
      inviteCode: "BEST-1234",
      coverUrl: "res:img_best_friends_1798563763244",
      allowExports: true,
      memberUids: [ALICE, BOB],
      adminUids: [ALICE],
      photoCount: 0,
      keyEpoch: 1,
      createdAt: ts,
      updatedAt: ts,
    });
  });

  const aliceDb = testEnv.authenticatedContext(ALICE).firestore();
  const bobDb = testEnv.authenticatedContext(BOB).firestore();
  const malloryDb = testEnv.authenticatedContext(MALLORY).firestore();
  const ts = pastTime(2000);

  // Base64 image data URI rejected
  await assertFails(
    aliceDb.collection("photos").doc("ph_bad").set({
      authorId: ALICE,
      authorName: "Alice",
      groupId: "grp_shared",
      groupName: "Best Friends",
      inPersonalLibrary: true,
      caption: "Inline base64",
      filterId: "35mm",
      filterIntensity: 0.7,
      aspectRatio: "4:5",
      imageUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      thumbnailUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      syncStatus: "SYNCED",
      favorite: false,
      savedByUids: [],
      memberUids: [ALICE, BOB],
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Valid group photo write
  await assertSucceeds(
    aliceDb.collection("photos").doc("ph_good").set({
      authorId: ALICE,
      authorName: "Alice",
      groupId: "grp_shared",
      groupName: "Best Friends",
      inPersonalLibrary: true,
      caption: "Sunset rooftop",
      filterId: "35mm",
      filterIntensity: 0.65,
      aspectRatio: "4:5",
      imageUrl: "https://example.com/photos/ph_good.jpg",
      thumbnailUrl: "https://example.com/photos/ph_good_thumb.jpg",
      syncStatus: "SYNCED",
      favorite: false,
      savedByUids: [],
      memberUids: [ALICE, BOB],
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Bob sees photo via scoped query; Mallory cannot
  await assertSucceeds(bobDb.collection("photos").where("memberUids", "array-contains", BOB).get());
  await assertFails(malloryDb.collection("photos").doc("ph_good").get());
  await assertFails(malloryDb.collection("photos").get());

  // Bob reacts & comments; Mallory blocked
  await assertSucceeds(
    bobDb.collection("reactions").doc(`ph_good_${BOB}_2764`).set({
      photoId: "ph_good",
      groupId: "grp_shared",
      userId: BOB,
      emoji: "❤️",
      memberUids: [ALICE, BOB],
      createdAt: pastTime(1000),
    })
  );
  await assertSucceeds(
    bobDb.collection("comments").doc("cmt_1").set({
      photoId: "ph_good",
      groupId: "grp_shared",
      authorId: BOB,
      authorName: "Bob",
      text: "Love this light!",
      memberUids: [ALICE, BOB],
      createdAt: pastTime(1000),
      updatedAt: pastTime(1000),
    })
  );
  await assertFails(
    malloryDb.collection("comments").doc("cmt_bad").set({
      photoId: "ph_good",
      groupId: "grp_shared",
      authorId: MALLORY,
      authorName: "Mallory",
      text: "Intrusion",
      memberUids: [ALICE, BOB],
      createdAt: pastTime(1000),
      updatedAt: pastTime(1000),
    })
  );

  // Alice sees Bob's reaction & comment
  await assertSucceeds(aliceDb.collection("reactions").where("memberUids", "array-contains", ALICE).get());
  await assertSucceeds(
    aliceDb.collection("comments").where("memberUids", "array-contains", ALICE).where("photoId", "==", "ph_good").get()
  );

  // Bob cannot delete Alice's photo; Alice can
  await assertFails(bobDb.collection("photos").doc("ph_good").delete());
  await assertSucceeds(aliceDb.collection("photos").doc("ph_good").delete());
});

// --- 5. Albums & Notifications (owner isolation) ---
test("Albums and notifications enforce strict owner isolation", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE).firestore();
  const bobDb = testEnv.authenticatedContext(BOB).firestore();
  const ts = pastTime(3000);

  await assertSucceeds(
    aliceDb.collection("albums").doc("alb_1").set({
      userId: ALICE,
      name: "Summer 2026",
      description: "Golden hour favorites",
      coverUrl: "res:img_college_days_1798563763133",
      photoIds: [],
      createdAt: ts,
      updatedAt: ts,
    })
  );
  await assertFails(bobDb.collection("albums").doc("alb_1").get());
  await assertSucceeds(aliceDb.collection("albums").where("userId", "==", ALICE).get());

  await assertSucceeds(
    aliceDb.collection("notifications").doc("ntf_1").set({
      recipientId: ALICE,
      senderId: ALICE,
      groupId: "",
      title: "Welcome",
      body: "Circle cloud is ready",
      unread: true,
      type: "SYSTEM",
      createdAt: ts,
    })
  );
  await assertFails(bobDb.collection("notifications").doc("ntf_1").get());
  await assertSucceeds(
    aliceDb.collection("notifications").doc("ntf_1").update({ unread: false })
  );
  await assertSucceeds(aliceDb.collection("notifications").where("recipientId", "==", ALICE).get());
});
