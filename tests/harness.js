/*
  Mini outil de test pour le navigateur (Node n'est pas nécessaire).
  Utilisation dans une page de test :
    test("nom", async () => { assertEqual(1 + 1, 2); });
    runTests();   // affiche le résultat dans la page
  Le résultat est aussi rangé dans window.testResults (pratique pour
  l'automatiser : { passed, failed, failures: [...] }).
*/

const tests = [];

export function test(name, fn) {
  tests.push({ name, fn });
}

export function assert(condition, message = "assertion fausse") {
  if (!condition) throw new Error(message);
}

export function assertEqual(actual, expected, message = "") {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message} attendu ${e}, obtenu ${a}`);
}

export async function runTests() {
  const out = document.getElementById("results");
  let passed = 0;
  const failures = [];
  for (const t of tests) {
    const li = document.createElement("li");
    try {
      await t.fn();
      passed++;
      li.textContent = `OK  ${t.name}`;
      li.className = "ok";
    } catch (err) {
      failures.push({ name: t.name, error: err.message });
      li.textContent = `ÉCHEC  ${t.name} : ${err.message}`;
      li.className = "ko";
      console.error(t.name, err);
    }
    out.append(li);
  }
  const summary = document.getElementById("summary");
  summary.textContent = `${passed} réussi(s), ${failures.length} échec(s)`;
  summary.className = failures.length ? "ko" : "ok";
  window.testResults = { passed, failed: failures.length, failures };
}
