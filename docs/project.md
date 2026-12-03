---
name: Orbit
driftIntervalDays: 7
reminderTime: '09:00'
testCommand: >-
  npx vitest run --reporter=default --reporter=junit
  --outputFile.junit=test-results/junit.xml
junitPath: test-results/junit.xml
codexCommand: codex --yolo
---

# Orbit

이 저장소의 `docs/`는 Orbit 자신의 데이터 폴더다 (자기 자신을 Orbit으로 관리).
