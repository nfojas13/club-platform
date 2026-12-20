# Windows shared library

C# server connection used by the client shell and Companion. P1-30 replaces the placeholder.

```
dotnet build packages/windows-shared
dotnet test packages/windows-shared
```

The solution also holds `Club.Contracts`, the generated types from `packages/contracts`.
