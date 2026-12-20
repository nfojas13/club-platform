# 0016 - Contract generators: openapi-typescript and NSwag

- Status: Accepted (2026-12-21, approved by the human)
- Date: 2026-12-21

## Context
ADR 0012 needs TypeScript and C# types from one set of sources, with output that is identical on every
machine. Versions, licences and release dates below were checked at npm, NuGet and GitHub on 2026-12-21.

## Decision
- The sources are OpenAPI 3.1 and JSON Schema 2020-12, written as JSON so that no YAML parser is needed.
  A small script merges them into one OpenAPI document, which feeds both generators.
- **TypeScript**: `openapi-typescript` 7.13.0 (MIT). Types only, no runtime code.
- **C#**: `NSwag.ConsoleCore` 14.8.0 (MIT), as a repo-local .NET tool. Data classes only, no HTTP client.
- The script refuses shapes that a generator turns into wrong code without a warning, such as unions, floats
  and required fields that may be null. Redocly's structure rule, part of `openapi-typescript`, refuses
  misspelled keywords.
- Generated C# lives in `packages/contracts/csharp/Club.Contracts`, so the owner of the contract also
  owns its C# types. `packages/windows-shared` references that project.

## Alternatives
- **@hey-api/openapi-ts** 0.99.0: supports TypeScript 6 officially, but is before 1.0, and `pnpm audit`
  reports 7 advisories in its dependencies, one critical.
- **json-schema-to-typescript** 16.0.0: healthy, but does not cover endpoints.
- **OpenAPI Generator**: needs Java. **Kiota**: its models need Kiota's runtime packages.
- **Our own C# writer**: no dependency, but more code to maintain than the settings for NSwag.

## Consequences
- `openapi-typescript` declares TypeScript 5 as its peer. 7.13.0 works with 6.0.3, so
  `pnpm-workspace.yaml` overrides the peer. Support for 6 is an open request
  ([2723](https://github.com/openapi-ts/openapi-typescript/issues/2723)); its last release was February
  2026. If it stalls, only one function in `generate.ts` changes, along with the type names consumers use.
- `openapi-typescript` uses the TypeScript compiler API, which TypeScript 7 changes
  ([2841](https://github.com/openapi-ts/openapi-typescript/issues/2841)). Like typescript-eslint, it may hold
  the repository on version 6.
- Generating needs the .NET SDK, also for someone who only changes TypeScript.
- A .NET tool manifest pins the version but, unlike the lockfiles, not a hash.
