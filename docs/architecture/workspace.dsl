# Authentication and authorization in Flag Controller (issue #99).
# Rendered SVGs live in apps/docs/static/img/architecture/. They use Structurizr's own renderer.
# To regenerate, from this directory:
#   docker network create sz-net
#   docker run -d --name sz-local --network sz-net -v "$PWD:/usr/local/structurizr" structurizr/structurizr:2026.10.26-playwright local
#   docker run --rm --network sz-net -v "$PWD/exports:/out" structurizr/structurizr:2026.10.26-playwright export -f svg -url http://sz-local:8080/workspace/1/diagrams -o /out
#   docker rm -f sz-local
workspace "Flag Controller authentication" "How users sign in and how the API decides what they can change." {

    !identifiers hierarchical

    model {
        user = person "Flag Controller user" "An engineer or product manager who manages feature flags."

        fc = softwareSystem "Flag Controller" "Self-hosted feature flag management." {
            ui = container "Web UI" "Login screen and flag management pages. Starts sign-in with the Better Auth client and checks the session before rendering protected pages." "Next.js"
            api = container "API" "Auth server (Better Auth) and REST API. Validates the session on every non-public route and checks team membership before writes." "Fastify, Better Auth"
            db = container "Database" "Users, OAuth accounts, sessions, organizations, teams, memberships and the audit log." "PostgreSQL" "Database"
        }

        idp = softwareSystem "Identity provider" "Signs users in. Either GitHub (an OAuth App) or any OpenID Connect provider such as Entra ID, Okta, Google or Keycloak. AUTH_PROVIDER picks one when the API starts." "External"

        directory = softwareSystem "Directory" "Planned: SCIM provisioning of users and groups (#91)." "External,Planned"

        user -> fc.ui "Signs in and manages flags using" "HTTPS"
        user -> idp "Signs in at" "HTTPS"
        fc.ui -> fc.api "Starts sign-in, checks the session, and calls the API with the session cookie" "JSON/HTTPS"
        fc.api -> fc.ui "Redirects the browser back to, with a session cookie" "HTTPS"
        fc.api -> idp "Redirects the browser to, then exchanges the code for a token and reads the profile" "OAuth 2.0 or OpenID Connect"
        idp -> fc.api "Redirects the browser back to the callback on" "HTTPS"
        fc.api -> fc.db "Reads and writes users, sessions and team memberships" "SQL"

        directory -> fc.api "Will provision users and groups through" "SCIM 2.0" "Planned"
    }

    views {
        systemContext fc "AuthContext" "Who takes part in signing in. The directory is planned, not built." {
            include *
            autolayout lr
        }

        container fc "AuthContainers" "The containers involved in authentication. flagd and the docs site are not shown." {
            include *
            exclude directory
            autolayout lr
        }

        dynamic fc "SignIn" "Signing in, as built today: GitHub or an OpenID Connect provider, chosen by AUTH_PROVIDER." {
            user -> fc.ui "Opens a page. There is no valid session, so the UI shows the login screen"
            user -> fc.ui "Selects Login"
            fc.ui -> fc.api "Calls signIn.social (GitHub) or signIn.sso (OpenID Connect) from the browser, as GET /api/config says"
            fc.api -> idp "Redirects the browser to the identity provider's authorization page"
            user -> idp "Signs in and approves access"
            idp -> fc.api "Redirects to the callback with an authorization code"
            fc.api -> idp "Exchanges the code for an access token and reads the profile"
            fc.api -> fc.db "Creates or reuses the user (OpenID Connect users are matched by the provider's subject, never email). A new user joins the default organization and team. Stores the session"
            fc.api -> fc.ui "Sets the session cookie and redirects back to the UI"
            autolayout tb
        }

        dynamic fc "AuthorizedWrite" "A signed-in change: authentication, then authorization." {
            user -> fc.ui "Changes a flag"
            fc.ui -> fc.api "Server action forwards the browser's session cookie with the request"
            fc.api -> fc.db "Authentication: looks up the session. Returns 401 if it is missing or expired"
            fc.api -> fc.db "Authorization: checks the user is on the team that owns the application. Returns 403 if not"
            fc.api -> fc.db "Writes the change and an audit log entry"
            autolayout lr
        }

        properties {
            # Hide the title/description/date footer: the date changes every render.
            "structurizr.metadata" "false"
        }

        styles {
            element "Person" {
                color #ffffff
                shape person
                background #08427b
            }
            element "Software System" {
                color #ffffff
                background #1168bd
            }
            element "Container" {
                color #ffffff
                background #438dd5
            }
            element "Boundary" {
                color #0b4884
            }
            element "Database" {
                shape cylinder
            }
            element "External" {
                background #999999
            }
            element "Planned" {
                border dashed
                opacity 60
            }
            relationship "Planned" {
                style dashed
                color #999999
            }
        }
    }

    configuration {
        scope softwaresystem
    }
}
