# syntax=docker/dockerfile:1
# {{name}}: ASP.NET Core service image. The PSO development kit travels with the build context in .pso/vendor/nuget (pso docker:build
# copies it there); every other package comes from nuget.org at the versions locked in packages.lock.json (restore fails if they drift).
FROM mcr.microsoft.com/dotnet/sdk:10.0.404-noble AS build
WORKDIR /src
COPY global.json nuget.config Directory.Build.props Directory.Packages.props {{Name}}.slnx ./
COPY .pso/vendor/nuget .pso/vendor/nuget
COPY src/{{Name}}/{{Name}}.csproj src/{{Name}}/packages.lock.json* src/{{Name}}/
RUN dotnet restore src/{{Name}}/{{Name}}.csproj --locked-mode
COPY src src
RUN dotnet publish src/{{Name}}/{{Name}}.csproj -c Release --no-restore -o /app /p:UseAppHost=false

FROM mcr.microsoft.com/dotnet/aspnet:10.0.15-noble
# curl only for the container health check; the image runs as the unprivileged user the .NET images define ($APP_UID)
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app .
USER $APP_UID
ENV ASPNETCORE_URLS= DOTNET_RUNNING_IN_CONTAINER=true PSO_ENV=production
EXPOSE {{port}}
ENTRYPOINT ["dotnet", "{{Name}}.dll"]
