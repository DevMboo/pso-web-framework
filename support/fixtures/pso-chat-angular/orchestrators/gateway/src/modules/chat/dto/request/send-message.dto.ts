import { Dto, Required, StringField, MinLength, MaxLength } from "@pso/http";

@Dto()
export class SendMessageDto {
  @Required() @StringField() @MinLength(1) @MaxLength(500)
  text!: string;
}
