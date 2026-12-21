# NFS-e Padrão Nacional: esquemas

`schemas/` traz os XSDs oficiais do leiaute 1.01 da NFS-e Nacional
(gov.br/nfse, documentação técnica), usados pelos testes para validar a DPS e o
pedido de cancelamento antes de qualquer envio.

O XSD oficial usa `^...$` em alguns `xs:pattern` (a Sefin, em .NET, trata como
âncoras). No libxml2 eles são literais; o teste remove as âncoras numa cópia
temporária. Não edite os arquivos daqui.

Os XSDs e a tabela de municípios IBGE
(`src/api/gateways/fiscal/national/municipios-ibge.json`) foram copiados do
pacote `nfse-padrao-nacional` 1.0.0 (licença MIT), que os distribui sem
alteração.
