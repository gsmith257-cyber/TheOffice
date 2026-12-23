# The ventures' environment

One Container Apps environment, `cae-ventures`, in a resource group that holds nothing else but the ventures' own resources. [`main.json`](main.json) makes it, and the owner deploys it once. Each venture's app, DNS zone and domain then comes into this group from its launch plan, which `control` sends to the review board and the executor applies with one of [the stack's templates](../../docs/spec/18-venture-infrastructure.md#the-shipped-templates) (lead decision L156).

The group is separate from the control plane's, because the executor may create and delete anything in it.

## Operator steps

1. In the company subscription, register the providers that the templates use. A role on one resource group cannot do that:

   ```sh
   for n in Microsoft.App Microsoft.Network Microsoft.DomainRegistration; do az provider register --namespace $n; done
   ```

2. Create the group in the region you want the ventures' apps in, then deploy the template and read its outputs:

   ```sh
   az group create --name <ventures group> --location <region>
   az deployment group create --resource-group <ventures group> --template-file infra/ventures/main.json --query properties.outputs
   ```

3. Give the executor's identity Contributor on this group, and on no other:

   ```sh
   az role assignment create --assignee-object-id <executor principalId> --assignee-principal-type ServicePrincipal \
     --role Contributor --scope $(az group show --name <ventures group> --query id --output tsv)
   ```

4. Set `VENTURE_APPS` on `control` and on the executor to `<subscription id>/<ventures group>`. On `control`, set `VENTURE_LOCATION` to the region, and `SITES_DOMAIN` to the output `sitesDomain`, or to a domain of your own whose wildcard points there.

Record the outputs and the date. To take it down, delete the group once no venture's app or domain is in it. The environment costs nothing on its own, as the template's `price` says.

## Checked, and not

[The brain's lint](../brain/README.md) reads this template with every other one under `infra/` (G-26). Nobody has deployed it yet: the api-version 2024-03-01 and the `defaultDomain` output are from Microsoft Learn, read on 22 December 2026.
