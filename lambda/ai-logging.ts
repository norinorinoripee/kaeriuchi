import {
  BedrockClient,
  DeleteModelInvocationLoggingConfigurationCommand,
  GetModelInvocationLoggingConfigurationCommand,
  PutModelInvocationLoggingConfigurationCommand,
} from "@aws-sdk/client-bedrock";
import { setLogging } from "@/server/ai/invocation-logging";
import { answer, type CloudFormationEvent } from "./cloudformation";

/** AI の呼び出しの記録の設定（infra/cdk/lib/ops.ts が、デプロイのときに動かす） */
export async function handler(
  event: CloudFormationEvent<{ LogGroupName: string; RoleArn: string }>,
) {
  const bedrock = new BedrockClient({});
  const { LogGroupName, RoleArn } = event.ResourceProperties;
  await answer(event, "ai-logging", () =>
    setLogging(
      event.RequestType,
      { logGroupName: LogGroupName, roleArn: RoleArn },
      {
        current: async () =>
          (
            await bedrock.send(
              new GetModelInvocationLoggingConfigurationCommand({}),
            )
          ).loggingConfig,
        put: async (loggingConfig) => {
          await bedrock.send(
            new PutModelInvocationLoggingConfigurationCommand({
              loggingConfig,
            }),
          );
        },
        remove: async () => {
          await bedrock.send(
            new DeleteModelInvocationLoggingConfigurationCommand({}),
          );
        },
      },
    ),
  );
}
