#!/usr/bin/env bash
# One-time setup so GitHub Actions can sign StreamScope with Azure Artifact Signing.
# Run it in Azure Cloud Shell (Bash) at https://shell.azure.com, signed in as the owner of the signing account.
# It finds your Artifact Signing account and certificate profile, creates an app registration that only this
# repository's workflow can use (OIDC federated credential, no password or secret), gives it the signer role on the
# certificate profile, and prints the values to paste back. Nothing it prints is a secret.
set -euo pipefail
REPO="leeerickson/StreamScope"
SUBJECT="repo:leeerickson@65357223/StreamScope@1468182381:environment:signing"   # GitHub's ID-based subject (owner@id/repo@id) for the "signing" environment
API="2024-02-05-preview"

echo "Looking for your Artifact Signing account…"
ACC_ID=$(az resource list --resource-type Microsoft.CodeSigning/codeSigningAccounts --query "[0].id" -o tsv)
if [ -z "$ACC_ID" ]; then
  echo "No Artifact Signing account in subscription $(az account show --query name -o tsv)."
  echo "If it is in another subscription, run:  az account set --subscription <name or id>   and run this again."
  exit 1
fi
ACC_NAME=$(basename "$ACC_ID")
ENDPOINT=$(az resource show --ids "$ACC_ID" --query properties.accountUri -o tsv)
PROFILES=$(az rest --method get --url "https://management.azure.com${ACC_ID}/certificateProfiles?api-version=${API}")
PROFILE=$(echo "$PROFILES" | jq -r '.value[0].name // empty')
PROFILE_ID=$(echo "$PROFILES" | jq -r '.value[0].id // empty')
if [ -z "$PROFILE" ]; then echo "The account $ACC_NAME has no certificate profile yet: create one in the portal first."; exit 1; fi
echo "Account: $ACC_NAME   Profile: $PROFILE   Endpoint: $ENDPOINT"

echo "Creating the app registration for GitHub Actions…"
APP_ID=$(az ad app list --display-name "StreamScope GitHub signing" --query "[0].appId" -o tsv)
[ -z "$APP_ID" ] && APP_ID=$(az ad app create --display-name "StreamScope GitHub signing" --query appId -o tsv)
az ad sp show --id "$APP_ID" >/dev/null 2>&1 || az ad sp create --id "$APP_ID" >/dev/null
SP_OID=$(az ad sp show --id "$APP_ID" --query id -o tsv)
if ! az ad app federated-credential list --id "$APP_ID" --query "[?subject=='$SUBJECT'] | [0].name" -o tsv | grep -q .; then
  az ad app federated-credential create --id "$APP_ID" --parameters "{\"name\":\"github-streamscope-signing\",\"issuer\":\"https://token.actions.githubusercontent.com\",\"subject\":\"$SUBJECT\",\"audiences\":[\"api://AzureADTokenExchange\"]}" >/dev/null
fi

echo "Giving it permission to sign with the certificate profile…"
for ROLE in "Artifact Signing Certificate Profile Signer" "Trusted Signing Certificate Profile Signer"; do
  if az role assignment create --assignee-object-id "$SP_OID" --assignee-principal-type ServicePrincipal --role "$ROLE" --scope "$PROFILE_ID" >/dev/null 2>&1; then
    echo "Role assigned: $ROLE"; ROLE_OK=1; break
  fi
done
[ "${ROLE_OK:-}" = 1 ] || { echo "Could not assign the signer role (you need Owner or User Access Administrator on the account)."; exit 1; }

echo
echo "================ paste everything below back to Claude ================"
echo "AZURE_TENANT_ID=$(az account show --query tenantId -o tsv)"
echo "AZURE_SUBSCRIPTION_ID=$(az account show --query id -o tsv)"
echo "AZURE_CLIENT_ID=$APP_ID"
echo "AZURE_SIGNING_ENDPOINT=$ENDPOINT"
echo "AZURE_SIGNING_ACCOUNT=$ACC_NAME"
echo "AZURE_SIGNING_PROFILE=$PROFILE"
echo "PROFILE_INFO=$(echo "$PROFILES" | jq -c '.value[0].properties | {profileType, status, organizationName: (.organizationName // .subjectName // null), commonName: (.commonName // null)}')"
echo "======================================================================="
