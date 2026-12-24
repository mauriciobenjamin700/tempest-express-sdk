# Utilidades BR

Helpers prontos para os campos de identidade e contato mais comuns em APIs
brasileiras: CPF, CNPJ, CEP, telefone e UF/cidades.

## Validação e normalização

```ts
import {
  isValidCpf,
  isValidCnpj,
  normalizeCpf,
  onlyDigits,
} from "tempest-express-sdk";

isValidCpf("529.982.247-25"); // true (formato + dígitos verificadores)
isValidCpf("111.111.111-11"); // false (sequência repetida)
normalizeCpf("529.982.247-25"); // "52998224725"
onlyDigits("(11) 99999-8888"); // "11999998888"
```

Disponíveis: `isValidCpf`, `isValidCnpj`, `isValidCpfCnpj`, `isValidCep`,
`isValidPhoneBr`, mais os `normalize*` correspondentes (que lançam em entrada
inválida).

## CNPJ com letras

Desde julho de 2026 a Receita Federal emite CNPJs com letras nas doze primeiras posições.
Os dois dígitos verificadores continuam sendo números. Nada muda no seu código, as mesmas
funções leem os dois:

```ts
import { isValidCnpj, normalizeCnpj } from "tempest-express-sdk";

isValidCnpj("11.222.333/0001-81"); // true
isValidCnpj("12.ABC.345/01DE-35"); // true
normalizeCnpj("12.abc.345/01de-35"); // "12ABC34501DE35"
```

A forma normalizada fica sempre em maiúsculas e sem máscara, então a mesma empresa nunca
aparece no banco escrita de dois jeitos.

!!! tip "Guarde como texto"
    Use `column.varchar(14)`. Uma coluna numérica, ou o `onlyDigits`, perde as letras.

## Campos Zod

Cada documento tem um campo Zod que valida **e** normaliza, tirando a máscara:

```ts
import { cnpjField, cpfField, phoneBrField, ufField, z } from "tempest-express-sdk";

const customerSchema = z.object({
  cpf: cpfField, // "529.982.247-25" → "52998224725"
  cnpj: cnpjField.optional(), // "12.abc.345/01de-35" → "12ABC34501DE35"
  phone: phoneBrField,
  uf: ufField, // "sp" → "SP"
});

customerSchema.parse({ cpf: "529.982.247-25", phone: "(11) 99999-8888", uf: "sp" });
```

Um valor inválido lança `ZodError`, que o handler de erro transforma em **422**.

## Estados e cidades

```ts
import { listStates, getState, isValidCity, statesByRegion, Region } from "tempest-express-sdk";

listStates().length; // 27
getState("SP")?.name; // "São Paulo"
isValidCity("são paulo", "SP"); // true (ignora acento e caixa)
statesByRegion(Region.SOUTH).map((s) => s.uf); // ["PR", "RS", "SC"]
```

!!! note "Dataset offline"
    O pacote embute todos os 27 estados e ~5,6 mil municípios — sem chamadas de
    rede. As comparações de cidade ignoram acento e caixa.

## Recapitulando

Validadores + campos Zod cobrem CPF/CNPJ/CEP/telefone; o dataset de UF/cidades é
offline. Tudo se integra ao envelope de erro padrão via `ZodError` → 422.
